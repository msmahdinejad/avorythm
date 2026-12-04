import assert from 'node:assert/strict';
import test from 'node:test';
import {installCaptureWorker} from './fake-capture-worker.mjs';

async function verifyReplay(engine) {
  let receive;
  let channel;
  let mediaRecorder;
  const files = new Map();
  installCaptureWorker(files);
  globalThis.chrome = {
    runtime: {
      onMessage: {addListener(listener) { receive = listener; }},
      async sendMessage() { return {ok: true}; }
    }
  };
  class AudioNode { connect() { return this; } disconnect() {} }
  globalThis.AudioContext = class {
    currentTime = 0;
    destination = {};
    audioWorklet = {addModule: async () => {}};
    createMediaStreamSource() { return new AudioNode(); }
    createGain() { const node = new AudioNode(); node.gain = {value: 1, setTargetAtTime() {}, cancelScheduledValues() {}}; return node; }
    async resume() {}
    async close() {}
  };
  globalThis.AudioWorkletNode = class extends AudioNode { constructor() { super(); this.port = {}; } };
  const stream = {getVideoTracks: () => [{}], getTracks: () => []};
  const root = {
    async *entries() {},
    async removeEntry(name) { files.delete(name); },
    async getFileHandle(name) {
      const chunks = files.get(name) || [];
      files.set(name, chunks);
      return {
        async createWritable() {
          return {
            async write(value) { chunks.push(value); },
            async close() {},
            async seek() {}
          };
        },
        async getFile() { return new Blob(chunks); }
      };
    }
  };
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {
    mediaDevices: {async getUserMedia() { return stream; }},
    storage: {async getDirectory() { return root; }}
  }});
  globalThis.BroadcastChannel = class {
    constructor() { this.messages = []; channel = this; }
    postMessage(message) { this.messages.push(message); }
    close() {}
  };
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true; }
    state = 'recording';
    mimeType = 'video/webm;codecs=vp9,opus';
    constructor() { mediaRecorder = this; }
    start() {}
    requestData() {}
    stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
  };
  globalThis.WebSocket = class {
    static OPEN = 1;
    static instances = [];
    readyState = 0;
    sent = [];
    constructor() {
      WebSocket.instances.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen(); });
    }
    send(payload) {
      const message = JSON.parse(payload);
      this.sent.push(message);
      if (!message.setup) return;
      queueMicrotask(() => this.onmessage({data: JSON.stringify({setupComplete: {}})}));
    }
    close() { this.readyState = 3; }
  };

  await import(`../extension/offscreen.js?replay=${engine}`);
  const response = await new Promise((resolve) => receive({
    target: 'offscreen', type: 'start', streamId: 'stream', apiKey: 'test-key', groqApiKey: '',
    config: {playbackMode: 'synchronized', syncBufferSeconds: 20, syncCaptionEngine: engine, targetLanguage: 'fa', recording: false}
  }, {}, resolve));
  assert.deepEqual(response, {ok: true});
  const expectedModel = engine === 'gemini' ? 'gemini-3.5-live-translate-preview' : engine;
  const setup = WebSocket.instances[0].sent[0].setup;
  assert.equal(setup.model, `models/${expectedModel}`);
  assert.equal(setup.generationConfig.translationConfig.targetLanguageCode, 'fa');
  mediaRecorder.ondataavailable({data: new Blob([Uint8Array.from([1, 2, 3, 4])])});
  await new Promise((resolve) => setTimeout(resolve, 0));

  channel.messages.length = 0;
  await channel.onmessage({data: {type: 'ready', position: 3.4}});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(channel.messages[0]?.type, 'session-reset');
  assert.equal(channel.messages[0]?.position, 3.4);
  assert.equal(channel.messages.some((message) => message.type === 'media-init'), true);
  const replay = channel.messages.find((message) => message.type === 'media-chunk');
  assert.equal(replay?.data?.size, 4, 'refresh must replay bytes already recorded before it resumes live chunks');

  channel.messages.length = 0;
  const firstSeek = channel.onmessage({data: {type: 'ready', position: 2}});
  channel.onmessage({data: {type: 'ready', position: 1.25}});
  await firstSeek;
  const resets = channel.messages.filter((message) => message.type === 'session-reset');
  assert.equal(resets.at(-1)?.position, 1.25, 'rapid seek requests must converge on the newest recorded position');

  await new Promise((resolve) => receive({target: 'offscreen', type: 'stop'}, {}, resolve));
}

for (const engine of ['gemini', 'gemini-4-live-translate']) {
  test(`replays the recorded OPFS snapshot with the ${engine} engine when the synchronized player refreshes`,
    () => verifyReplay(engine));
}
