// テスト用の偽マイク: getUserMedia を WebAudio の発振音（440Hz、0.5秒ごとに強弱）に置き換える
(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (!c || !c.audio) return orig(c);
    const ac = new AudioContext();
    const osc = ac.createOscillator();
    osc.frequency.value = 440;
    const gain = ac.createGain();
    gain.gain.value = 0.3;
    const lfo = ac.createOscillator();
    lfo.type = "square"; lfo.frequency.value = 1;
    const lfoGain = ac.createGain(); lfoGain.gain.value = 0.2;
    lfo.connect(lfoGain).connect(gain.gain);
    const dst = ac.createMediaStreamDestination();
    osc.connect(gain).connect(dst);
    osc.start(); lfo.start();
    window.__fakeMicCount = (window.__fakeMicCount || 0) + 1;
    return dst.stream;
  };
})();
