import assert from 'node:assert/strict';
import test from 'node:test';

async function exerciseLowLatencyEngine(engine, model) {
  let receive;
  let worklet;
  const reports = [];
  let sourceReported;
  const sourceReport = new Promise((resolve) => { sourceReported = resolve; });
  globalThis.chrome = {
    runtime: {
      onMessage: {addListener(listener) { receive = listener; }},
      async sendMessage(message) {
        reports.push(message);
        if (message.update?.sourceText) sourceReported();
        return {ok: true};
      }
    }
  };
  class AudioNode {
    connect() { return this; }
    disconnect() {}
  }
  class FakeAudioContext {
    currentTime = 0;
    destination = {};
    audioWorklet = {addModule: async () => {}};
    createMediaStreamSource() { return new AudioNode(); }
    createGain() {
      const node = new AudioNode();
      node.gain = {value: 1, setTargetAtTime() {}, cancelScheduledValues() {}};
      return node;
    }
    async resume() {}
    async close() {}
  }
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = class extends AudioNode {
    constructor() {
      super();
      this.port = {};
      worklet = this;
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {mediaDevices: {async getUserMedia() { return {getTracks: () => []}; }}}
  });

  globalThis.WebSocket = class {
    static OPEN = 1;
    static instances = [];
    readyState = 0;
    sent = [];
    constructor(url) {
      assert.match(url, /v1beta\.GenerativeService\.BidiGenerateContent\?key=test-key$/);
      WebSocket.instances.push(this);
      queueMicrotask(() => {
        this.readyState = WebSocket.OPEN;
        this.onopen();
      });
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
      if (!this.sent.at(-1).setup) return;
      class DelayedBlob extends Blob {
        async text() {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return super.text();
        }
      }
      queueMicrotask(() => {
        this.onmessage({data: new DelayedBlob([JSON.stringify({setupComplete: {}})])});
        this.onmessage({data: new Blob([JSON.stringify({
          serverContent: {inputTranscription: {text: 'Hello', finished: false}}
        })])});
      });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.());
    }
  };

  await import(`../extension/offscreen.js?low-latency=${encodeURIComponent(engine)}`);
  const response = await new Promise((resolve) => receive({
    target: 'offscreen',
    type: 'start',
    streamId: 'test-stream',
    apiKey: 'test-key',
    config: {
      playbackMode: 'low-latency',
      targetLanguage: 'fa',
      syncCaptionEngine: engine,
      originalAudioEnabled: false,
      dubAudioEnabled: true,
      originalVolume: 0,
      dubVolume: 1,
      autoDuck: true,
      recording: false
    }
  }, {}, resolve));

  assert.deepEqual(response, {ok: true});
  assert.equal(WebSocket.instances[0].sent[0].setup.model, `models/${model}`,
    'on-page translation must use the selected Live engine');
  await sourceReport;
  assert.deepEqual(reports.map(({update}) => update.status || update.sourceText).filter(Boolean), [
    'connected',
    'Hello'
  ]);

  worklet.port.onmessage({data: Uint8Array.from([0, 1])});
  assert.equal(WebSocket.instances[0].sent.at(-1).realtimeInput.audio.data, 'AAE=');

  WebSocket.instances[0].onmessage({data: new Blob([JSON.stringify({goAway: {timeLeft: '10s'}})])});
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (let index = 0; index < 25; index += 1) {
    worklet.port.onmessage({data: Uint8Array.from([index, 0])});
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(WebSocket.instances.length, 2);
  assert.equal(WebSocket.instances[1].sent[0].setup.model, `models/${model}`,
    'reconnecting must retain the selected Live engine');
  assert.equal(WebSocket.instances[1].sent.filter((message) => message.realtimeInput?.audio).length, 25);

  const stopped = await new Promise((resolve) => receive({
    target: 'offscreen',
    type: 'stop'
  }, {}, resolve));
  assert.deepEqual(stopped, {ok: true});
  assert.equal(reports.some((message) => message.type === 'download'), false);
  assert.equal(reports.some((message) => message.update?.recordingReady), false);
}

for (const [engine, model] of [
  ['gemini', 'gemini-3.5-live-translate-preview'],
  ['gemini-4-live-translate', 'gemini-4-live-translate']
]) {
  test(`on-page ${engine} selection survives Blob message handling and reconnection`, async () => {
    await exerciseLowLatencyEngine(engine, model);
  });
}
