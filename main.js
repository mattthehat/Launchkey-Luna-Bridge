(async () => {
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $('status').textContent = text; };
  const hex = (b) => b.toString(16).padStart(2, '0').toUpperCase();
  const lines = [];

  function log(text) {
    lines.push(text);
    if (lines.length > 400) lines.shift();
    $('log').value = lines.join('\n');
    $('log').scrollTop = $('log').scrollHeight;
  }

  let luna;
  try { luna = await Luna.connect(); } catch (e) { say(e.message); return; }
  Luna.bindShortcuts(luna);

  const input = new Luna.MidiInput(luna);
  const output = new Luna.SendMidi(luna);
  let stops = [];

  // Transport: Learn stores which message each button sends, then that message runs the command.
  const KEY = 'launchkey-bridge.transport';
  const NAMES = { play: 'Play', stop: 'Stop', record: 'Record', loop: 'Loop' };
  let map = {};
  try { map = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { /* start empty */ }
  let learning = null;
  // MK4 transport buttons on the DAW port: CC number on channel 1 (same numbers Ardour uses).
  // A learnt mapping for a command replaces its built-in one.
  const BUILT_IN = { 115: 'play', 116: 'stop', 117: 'record', 118: 'loop' };

  const commands = {
    play: (t) => t.play(),
    stop: (t) => t.stop(),
    record: (t) => t.toggleRecord(),
    loop: (t) => t.looping.set(!t.looping.value),
  };

  function showMapped() {
    $('mapped').textContent = learning
      ? `Now press ${NAMES[learning]} on the Launchkey…`
      : 'Transport buttons work as they are. Use Learn only to change one.';
  }

  let bank = 0;              // index of the track under fader 1
  let buttonMode = 'arm';    // what buttons 1-8 under the faders do; button 9 switches it
  let encoderMode = 1;       // 1 mixer (pan), 2 plugin, 4 sends
  let page = 0;              // plugin parameter page, eight to a page
  let insert = 0;            // which loaded plugin on the selected track the encoders drive
  let send = 0;              // which of the eight sends the encoders drive
  let followed;              // the selected track the fader bank last moved to
  let shift = false;
  const loaded = new WeakMap();
  const faders = Array.from({ length: 9 }, () => ({}));
  const touches = new Map(); // control -> timer that releases it
  let queue = Promise.resolve();

  // Keyboard screen and lights. Colour numbers and message layouts are the ones Ardour uses.
  let dawActive = false;
  const sent = new Map(); // what the keyboard is showing, so only changes are sent
  const HEADER = [0xf0, 0x00, 0x20, 0x29, 0x02, 0x14]; // MK4 25-88; the Minis differ
  const STATIONARY = 0x20;
  const TEMPORARY = 0x21;
  const ascii = (text) => Array.from(String(text).replace(/[–—]/g, '-'))
    .map((c) => c.charCodeAt(0)).filter((c) => c >= 32 && c < 127).slice(0, 16);

  async function sysex(body) {
    for (const d of dawOutputs()) await output.sendSysExToOutput(d, [...HEADER, ...body, 0xf7]);
  }

  // Command 04 sets a display's layout, command 06 sets a line of text (bit 6 shows it).
  async function screen(target, first, second) {
    await sysex([0x04, target, 0x01]);
    await sysex([0x06, target, 0x00, ...ascii(first)]);
    await sysex([0x06, target, 0x41, ...ascii(second)]);
  }

  async function light(status, number, colour) {
    const key = `${status}:${number}`;
    if (sent.get(key) === colour) return;
    sent.set(key, colour);
    for (const d of dawOutputs()) await output.sendMidiToOutput(d, status, number, colour);
  }

  // Runs a few times a second, so changes made with the mouse show on the keyboard too.
  let painting = false;
  async function paint() {
    if (!dawActive || painting || !dawOutputs().length) return;
    painting = true;
    try {
      const session = await luna.session();
      const selected = session.focusedTrack.value;
      if (selected && selected.id !== followed) {
        followed = selected.id;
        insert = 0;
        page = 0;
        const at = session.visibleTracks.findIndex((t) => t.id === selected.id);
        if (at >= 0) bank = Math.floor(at / 8) * 8;
      }
      for (let i = 0; i < 8; i++) {
        const track = await strip(i);
        // Pads: dim means there is a track, bright means muted (top) or soloed (bottom).
        await light(0x90, 0x60 + i, !track ? 0 : track.mute.on ? 0x0d : 0x49);
        await light(0x90, 0x70 + i, !track ? 0 : track.solo.on ? 0x15 : 0x4b);
        // Fader buttons: red for armed, white for the selected track.
        const lit = track && (buttonMode === 'arm' ? track.recordEnabled.value : track.id === selected?.id);
        await light(0xb0, 0x25 + i, lit ? (buttonMode === 'arm' ? 0x05 : 0x03) : 0);
      }
      for (let i = 0; i < 8; i++) await label(i, await encoderTarget(i), false);
      const title = `Tracks ${bank + 1}-${bank + 8}`;
      const name = selected?.name.value ?? '';
      if (sent.get('screen') !== `${title}|${name}`) {
        sent.set('screen', `${title}|${name}`);
        await screen(STATIONARY, title, name);
      }
    } catch (e) {
      log(`Error: ${e.message}`);
    } finally {
      painting = false;
    }
  }

  function show(text) {
    $('faders').textContent = text;
    if (!dawActive) return;
    const at = text.indexOf(': ');
    const [first, second] = at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 2).replace('move ', '').replace(' to pick up at', ' to')];
    screen(TEMPORARY, first, second).catch((e) => log(`Error: ${e.message}`));
  }
  const once = (key, load) => {
    if (!loaded.has(key)) loaded.set(key, load());
    return loaded.get(key);
  };

  async function strip(index) {
    const session = await luna.session();
    const channel = index === 8 ? session.master : session.visibleTracks[bank + index];
    if (channel) await once(channel, () => channel.loadStrip());
    return channel;
  }

  // Hold one touch per sweep of a fader or encoder, so LUNA records a single undo step.
  function write(control, value) {
    if (!touches.has(control)) control.begin();
    clearTimeout(touches.get(control));
    touches.set(control, setTimeout(() => { control.end(); touches.delete(control); }, 600));
    return control.normalized.set(Math.min(1, Math.max(0, value)));
  }

  // LUNA sends the display text a moment after a write, so read it shortly afterwards.
  let labelTimer;
  const showSoon = (name, control) => {
    clearTimeout(labelTimer);
    labelTimer = setTimeout(() => show(`${name}: ${control.display.value}`), 150);
  };

  // The faders have no motors: each does nothing until it reaches LUNA's current level.
  async function moveFader(index, position) {
    const f = faders[index];
    const channel = await strip(index);
    if (!channel) { show(`Fader ${index + 1}: no track there`); return; }
    const gain = channel.gain;
    const current = gain.normalized.value;
    const previous = f.position;
    f.position = position;
    const name = index === 8 ? 'Master' : channel.name.value;
    const inStep = f.gain === gain && Math.abs(current - f.written) < 0.02;
    const reached = Math.abs(position - current) < 0.03
      || (f.gain === gain && previous !== undefined && (previous - current) * (position - current) <= 0);
    f.gain = gain;
    if (!inStep && !reached) {
      f.written = undefined;
      clearTimeout(labelTimer);
      show(`Fader ${index + 1} (${name}): move ${position < current ? 'up' : 'down'} to pick up at ${gain.display.value} dB`);
      return;
    }
    f.written = position;
    await write(gain, position);
    showSoon(`${name} volume (dB)`, gain);
  }

  async function selectTrack(track) {
    const session = await luna.session();
    await session.selectTimeline({ tracks: [track] });
    page = 0;
    show(`Selected ${track.name.value}`);
  }

  async function stepTrack(by) {
    const session = await luna.session();
    const tracks = session.visibleTracks;
    if (!tracks.length) return;
    const at = tracks.findIndex((t) => t.id === session.focusedTrack.value?.id);
    const next = Math.min(tracks.length - 1, Math.max(0, at + by));
    bank = Math.floor(next / 8) * 8;
    await selectTrack(tracks[next]);
    show(`Selected ${tracks[next].name.value}. Faders are on tracks ${bank + 1}–${bank + 8}`);
  }

  async function stripButton(index) {
    const track = await strip(index);
    if (!track) return;
    if (buttonMode === 'select') return selectTrack(track);
    const on = !track.recordEnabled.value;
    await track.recordEnabled.set(on);
    show(`${track.name.value}: record ${on ? 'armed' : 'disarmed'}`);
  }

  async function pad(index, property) {
    const track = await strip(index);
    if (!track) return;
    await track[property].toggle();
    show(`${track.name.value}: ${property} toggled`);
  }

  async function currentInsert() {
    const session = await luna.session();
    const track = session.focusedTrack.value;
    if (!track) return {};
    await once(track.effects, () => track.effects.load());
    const slots = track.loadedEffects;
    insert = Math.min(insert, Math.max(0, slots.length - 1));
    const slot = slots[insert];
    if (slot) await once(slot.controls, () => slot.controls.load());
    return { track, slots, slot };
  }

  async function encoderTarget(index) {
    if (encoderMode === 2) {
      const { track, slot } = await currentInsert();
      const param = slot?.params[page * 8 + index];
      if (!param) return { name: slot ? '' : 'No plugin', controls: [] };
      return { name: param.name.value, title: `${track.name.value} ${slot.pluginName.value || 'insert'}`, controls: [param] };
    }
    const track = await strip(index);
    if (!track) return { name: '', controls: [] };
    const name = track.name.value;
    if (encoderMode === 4) {
      await once(track.outputs, () => track.outputs.load());
      const output = track.outputs.byId(`send_${send}`);
      if (!output) return { name, controls: [] };
      await once(output, () => output.controls.load());
      return { name, title: `${name} send ${send + 1}`, controls: [output.gain] };
    }
    // A stereo track has left and right pans; both move together.
    return { name, title: `${name} pan`, controls: track.main.pans };
  }

  // Each encoder has its own display (targets 0x15-0x1C): line 1 name, line 2 value.
  async function label(index, target, popUp) {
    if (!dawActive) return;
    const name = target.name || '-';
    const value = target.controls[0]?.display.value ?? '';
    const key = `encoder${index}`;
    if (!popUp && sent.get(key) === `${name}|${value}`) return;
    sent.set(key, `${name}|${value}`);
    await sysex([0x04, 0x15 + index, 0x62]);
    await sysex([0x06, 0x15 + index, 0x01, ...ascii(name)]);
    await sysex([0x06, 0x15 + index, popUp ? 0x42 : 0x02, ...ascii(value)]);
  }

  const labelTimers = [];
  async function turn(index, steps) {
    const target = await encoderTarget(index);
    if (!target.controls.length) return;
    await Promise.all(target.controls.map((c) => write(c, c.normalized.value + steps * 0.008)));
    clearTimeout(labelTimers[index]);
    labelTimers[index] = setTimeout(() => {
      $('faders').textContent = `${target.title}: ${target.controls[0].display.value}`;
      label(index, target, true).catch((e) => log(`Error: ${e.message}`));
    }, 120);
  }

  async function stepInsert(by) {
    const { track, slots } = await currentInsert();
    if (!track) return;
    if (!slots.length) return show(`${track.name.value}: no plugins`);
    insert = Math.min(slots.length - 1, Math.max(0, insert + by));
    page = 0;
    const { slot } = await currentInsert();
    show(`Insert ${insert + 1} of ${slots.length}: ${slot.pluginName.value || 'plugin'}`);
  }

  async function bypass() {
    const { slot } = await currentInsert();
    if (!slot) return show('No plugin to bypass');
    const off = slot.bypassed.value !== true;
    await slot.setBypassed(off);
    show(`${slot.pluginName.value || 'Plugin'}: ${off ? 'bypassed' : 'in'}`);
  }

  // The encoder arrows: parameter page in Plugin mode, send number in Sends mode.
  async function stepPage(by) {
    if (encoderMode === 4) {
      send = Math.min(7, Math.max(0, send + by));
      return show(`Encoders on send ${send + 1}`);
    }
    if (encoderMode !== 2) return;
    const { slot } = await currentInsert();
    const last = Math.max(0, Math.ceil((slot?.params.length ?? 0) / 8) - 1);
    page = Math.min(last, Math.max(0, page + by));
    show(`Parameter page ${page + 1} of ${last + 1}`);
  }

  async function addMarker() {
    const session = await luna.session();
    const name = `Marker ${session.markers.items.length + 1}`;
    await session.addMarker(Math.round(session.transport.tick), name);
    show(`Added ${name}`);
  }

  async function jumpMarker(by) {
    const session = await luna.session();
    const now = session.transport.tick;
    const markers = session.markers.sorted;
    // Going back allows a beat of grace, so a second press while playing moves on again.
    const marker = by > 0
      ? markers.find((m) => m.location.value > now)
      : markers.filter((m) => m.location.value < now - Luna.TICKS_PER_BEAT).pop();
    if (!marker) return show(by > 0 ? 'No later marker' : 'No earlier marker');
    await session.transport.seek(marker.location.value);
    show(`Went to ${marker.name.value}`);
  }

  async function transport(command) {
    const session = await luna.session();
    await commands[command](session.transport);
    log(`${NAMES[command]} sent to LUNA`);
  }

  async function metronome() {
    const t = (await luna.session()).transport;
    const on = !t.clickDuringPlay.value;
    await t.clickDuringPlay.set(on);
    await t.clickDuringRecord.set(on);
    show(`Metronome ${on ? 'on' : 'off'}`);
  }

  async function undo() {
    const session = await luna.session();
    const redo = shift;
    await (redo ? session.redo() : session.undo());
    show(redo ? 'Redo' : 'Undo');
  }

  // Work out what a message from the DAW port asks for. Returns a function, or nothing.
  function action(m) {
    const type = m.status & 0xf0;
    const { data1: number, data2: value } = m;
    if (m.status === 0xbf && number >= 5 && number <= 13) return () => moveFader(number - 5, value / 127);
    if (m.status === 0xb6 && number === 0x1e) { encoderMode = value; page = 0; sent.clear(); return; }
    if (type === 0x90 && value > 0 && m.status !== 0x9f) {
      if (number >= 0x60 && number <= 0x67) return () => pad(number - 0x60, 'mute');
      if (number >= 0x70 && number <= 0x77) return () => pad(number - 0x70, 'solo');
      return;
    }
    if (type !== 0xb0) return;
    if (number >= 0x55 && number <= 0x5c) return () => turn(number - 0x55, value - 64);
    if (m.status !== 0xb0) return;
    if (number === 0x3f) { shift = value > 0; return; }
    if (value === 0) return;
    if (number >= 0x25 && number <= 0x2c) return () => stripButton(number - 0x25);
    if (number === 0x2d) {
      buttonMode = buttonMode === 'arm' ? 'select' : 'arm';
      return async () => show(`Fader buttons now ${buttonMode === 'arm' ? 'record-arm' : 'select'} tracks`);
    }
    // With Shift held, the track buttons send 0x6D and 0x6C and move between markers.
    if (number === 0x6d || (number === 0x67 && shift)) return () => jumpMarker(-1);
    if (number === 0x6c || (number === 0x66 && shift)) return () => jumpMarker(1);
    if (number === 0x67) return () => stepTrack(-1);
    if (number === 0x66) return () => stepTrack(1);
    if (number === 0x03) return addMarker;                       // Capture MIDI
    if (number === 0x6a) return () => stepInsert(-1);            // pad up arrow
    if (number === 0x6b) return () => stepInsert(1);             // pad down arrow
    if (number === 0x68) return bypass;                          // button right of the top pads
    if (number === 0x33) return () => stepPage(-1);
    if (number === 0x34 || number === 0x44) return () => stepPage(1);
    if (number === 0x4c) return metronome;
    if (number === 0x4d) return undo;
    if (BUILT_IN[number] && !map[BUILT_IN[number]]) return () => transport(BUILT_IN[number]);
  }

  async function handle(device, m) {
    const id = `${device}|${m.status}|${m.data1}`;
    const isButton = (m.type === 'noteOn' || m.type === 'controlChange') && m.data2 > 0 && m.channel !== 14;
    if (learning) {
      if (!isButton) return;
      for (const c of Object.keys(map)) if (map[c] === id) delete map[c];
      map[learning] = id;
      log(`${NAMES[learning]} learnt: ${id}`);
      learning = null;
      try { localStorage.setItem(KEY, JSON.stringify(map)); } catch (e) { log('Could not save the mapping'); }
      showMapped();
      return;
    }
    const learnt = Object.keys(map).find((c) => map[c] === id);
    const run = learnt
      ? (isButton ? () => transport(learnt) : undefined)
      : (/daw/i.test(device) ? action(m) : undefined);
    if (!run) return;
    // One at a time and in order, so a fast sweep cannot overtake itself.
    queue = queue.then(run).catch((e) => log(`Error: ${e.message}`));
  }

  document.querySelectorAll('[data-learn]').forEach((button) => {
    button.onclick = () => { learning = button.dataset.learn; showMapped(); };
  });
  showMapped();

  let listening = '';

  const all = () => luna.midiDevices.items;
  const launchkeys = () => all().filter((d) => /launchkey/i.test(d.name.value || ''));
  const dawOutputs = () => launchkeys().filter((d) => d.outputPort && /daw/i.test(d.name.value));

  function refresh() {
    $('devices').value = 'MIDI devices LUNA can see:\n' + all()
      .map((d) => `${d.name.value}  [${d.inputPort ? 'in' : '--'} ${d.outputPort ? 'out' : '---'}]`)
      .join('\n');

    const sources = launchkeys().filter((d) => d.inputPort);
    const key = sources.map((d) => d.inputPort.path).join('|');
    if (key !== listening) {
      listening = key;
      stops.forEach((stop) => stop());
      stops = sources.map((d) => input.listen(d, (m) => {
        const bytes = m.sysex || [m.status, m.data1, m.data2];
        log(`${d.name.value} | ${m.type} | ${bytes.map(hex).join(' ')}`);
        handle(d.name.value, m).catch((e) => log(`Error: ${e.message}`));
      }, { sysex: true }));
    }
    say(sources.length
      ? `Listening to: ${sources.map((d) => d.name.value).join(', ')}`
      : 'LUNA lists no Launchkey input. Check its MIDI settings.');
  }

  // 9F 0C 7F enables DAW mode, 9F 0C 00 disables it (Launchkey MK4 programmer's reference).
  async function dawMode(on) {
    const targets = dawOutputs();
    if (!targets.length) { log('No Launchkey DAW output found, so nothing was sent.'); return; }
    for (const d of targets) {
      await output.sendMidiToOutput(d, 0x9f, 0x0c, on ? 0x7f : 0x00);
      // B6 1F 01 puts the faders in Volume mode (MK4 programmer's reference).
      if (on) {
        await output.sendMidiToOutput(d, 0xb6, 0x1f, 0x01); // faders: volume
        await output.sendMidiToOutput(d, 0xb6, 0x1e, 0x01); // encoders: mixer
        await output.sendMidiToOutput(d, 0xb6, 0x45, 0x7f); // encoders: relative (as Ardour does)
      }
      log(`Sent DAW mode ${on ? 'on' : 'off'} to ${d.name.value}`);
    }
    sent.clear();
    dawActive = on;
  }

  const report = (p) => p.catch((e) => log(`Error: ${e.message}`));
  $('dawOn').onclick = () => report(dawMode(true));
  $('dawOff').onclick = () => report(dawMode(false));
  $('clear').onclick = () => { lines.length = 0; $('log').value = ''; };
  $('select').onclick = () => {
    $('log').value = `${$('devices').value}\n\n${lines.join('\n')}`;
    $('log').select();
  };

  // Switch DAW mode on by itself whenever the Launchkey's DAW port appears.
  let dawPort = '';
  const autoDaw = () => {
    const key = dawOutputs().map((d) => d.outputPort.path).join('|');
    if (key && key !== dawPort) report(dawMode(true));
    dawPort = key;
  };

  await luna.midiDevices.watch().ready;
  luna.midiDevices.onChange(() => { refresh(); autoDaw(); });
  refresh();
  autoDaw();
  setInterval(paint, 250);
})();
