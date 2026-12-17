const body = { female: 1, child: 0 };
const pitch = { m: 190, n: 214, g: 201, z: 210, ʃ: 210 };

async function loadChimera() {
  if (location.protocol !== 'file:') {
    const response = await fetch('vendor/chimera.wasm');
    if (!response.ok) throw new Error(`chimera.wasm HTTP ${response.status}`);
    return WebAssembly.compile(await response.arrayBuffer());
  }

  // file:// cannot reliably fetch sibling files. Use the offline bundle only here.
  if (typeof chimeraWasm === 'undefined') {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/chimera.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('無法載入離線語音引擎'));
      document.head.append(script);
    });
  }
  const bytes = Uint8Array.from(atob(chimeraWasm), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return WebAssembly.compile(await new Response(stream).arrayBuffer());
}

// Compile before the first press, but start audio only from a user gesture.
let engine = loadChimera();
engine.catch(() => { engine = null; });

// CHIMERA's planner uses JSON over the WASM ABI. Only the worklet renders audio.
function plan(engine, request) {
  const data = new TextEncoder().encode(JSON.stringify(request));
  const ptr = engine.chimera_alloc(data.length);
  try {
    new Uint8Array(engine.memory.buffer, ptr, data.length).set(data);
    const status = engine.chimera_call(ptr, data.length);
    const result = new Uint8Array(
      engine.memory.buffer, engine.chimera_result_ptr(), engine.chimera_result_len()
    );
    const value = JSON.parse(new TextDecoder().decode(result));
    if (status) throw new Error(value.error);
    return value;
  } finally {
    engine.chimera_free(ptr, data.length);
  }
}

function consonant(engine, ipa) {
  const { gestures } = plan(engine, {
    fn: 'planPhrases',
    phrases: [{ segments: [{ ipa, stress: 0 }], intonation: 'statement', pause: 0 }],
    options: { body, rate: 1, t0: 0 },
  });
  return gestures.filter(g => g.label !== 'exhale');
}

function sustained(engine, ipa) {
  // /ŋ/ and /g/ share the same tongue position. Only /ŋ/ lets air through the nose.
  const gestures = consonant(engine, ipa === 'g' ? 'ŋ' : ipa);
  for (const gesture of gestures) {
    gesture.tag = 1;
    gesture.t1 = 1e9;
    if (gesture.label === 'breath') {
      gesture.rampOut = 0.025;
    } else {
      // Form the constriction before voicing, and keep it until the airflow stops.
      gesture.t0 -= 0.025;
      gesture.releaseHold = ipa === 'g' ? 0 : 0.08;
    }
  }
  return gestures;
}

async function createVoice(context) {
  if (!context.audioWorklet) throw new Error('此頁面無法使用 AudioWorklet');
  const module = await (engine ??= loadChimera());
  const planner = new WebAssembly.Instance(module).exports;
  const notes = new Map();
  for (const ipa of Object.keys(pitch)) notes.set(ipa, sustained(planner, ipa));
  const burst = consonant(planner, 'g');
  // The tongue is already in position after /ŋ/. Skip the standalone /g/ onset.
  for (const gesture of burst) {
    gesture.t0 = 0;
    gesture.t1 -= 0.055;
  }

  const url = location.protocol === 'file:'
    ? 'data:text/javascript;charset=utf-8,' + encodeURIComponent(chimeraProcessor)
    : 'vendor/processor.js';
  try {
    await context.audioWorklet.addModule(url);
  } catch (error) {
    throw new Error(`載入音訊處理器失敗（${error.message}）`);
  }

  const node = new AudioWorkletNode(context, 'chimera', {
    numberOfInputs: 0, outputChannelCount: [1], processorOptions: { module },
  });
  node.onprocessorerror = () => showError(new Error('音訊處理器停止運作'), context);
  node.port.onmessage = ({ data }) => {
    if (data.type === 'error') showError(new Error(data.message), context);
  };
  const send = message => node.port.postMessage(message);
  send({ type: 'telemetry', enabled: false });
  send({ type: 'body', body });
  node.connect(context.destination);

  function schedule(gestures, replace) {
    send({ type: 'schedule', gestures, segments: [], replace, lead: 0 });
  }

  return {
    start(ipa) {
      send({ type: 'source', values: { f0: pitch[ipa], breathiness: 0.22 } });
      schedule(notes.get(ipa), true);
    },
    release(ipa) {
      send({ type: 'release', tag: 1 });
      if (ipa === 'g') schedule(burst, false);
    },
    cancel() {
      send({ type: 'stopSpeech' });
    },
  };
}

let audio;
let ready;
let active;
let idleTimer;

const message = document.getElementById('voice-error');

function showError(error, context) {
  if (context !== audio) return;
  console.error(error);
  clearTimeout(idleTimer);
  active?.button.classList.remove('playing');
  active = null;
  audio?.close().catch(console.error);
  audio = ready = engine = null;
  message.textContent = `無法啟動語音（${error.message}）。請再按一次音標重試。`;
  message.hidden = false;
}

function startSound(button, input) {
  clearTimeout(idleTimer);
  active?.button.classList.remove('playing');
  const ipa = button.dataset.sound;
  active = { button, input, ipa };
  button.classList.add('playing');
  message.hidden = true;
  try {
    audio ??= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const context = audio;
    context.resume().catch(error => showError(error, context));
    ready ??= createVoice(context);
    ready.then(voice => voice.start(ipa)).catch(error => showError(error, context));
  } catch (error) {
    showError(error, audio);
  }
}

function finishSound(release) {
  if (!active) return;
  const { button, ipa } = active;
  active = null;
  button.classList.remove('playing');
  const context = audio;
  ready.then(voice => {
    if (context !== audio) return;
    if (release) voice.release(ipa);
    else voice.cancel();
    if (!active) idleTimer = setTimeout(() => context.suspend().catch(console.error), 500);
  }).catch(error => showError(error, context));
}

function cancelSound() {
  finishSound(false);
}

for (const button of document.querySelectorAll('button[data-sound]')) {
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    startSound(button, event.pointerId);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, event => {
      if (active?.input === event.pointerId) finishSound(type === 'pointerup');
    });
  }
  button.addEventListener('contextmenu', event => event.preventDefault());

  button.addEventListener('keydown', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) startSound(button, event.key);
  });
  button.addEventListener('keyup', event => {
    if (active?.button === button && active.input === event.key) finishSound(true);
  });
  button.addEventListener('blur', () => {
    if (active?.button === button) cancelSound();
  });
}

window.addEventListener('blur', cancelSound);
window.addEventListener('pagehide', cancelSound);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelSound();
});
