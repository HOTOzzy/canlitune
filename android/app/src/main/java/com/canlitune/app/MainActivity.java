package com.canlitune.app;

import android.Manifest;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.Log;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.Iterator;
import java.util.Locale;

/** Hosts the shared CanlıTune UI (assets/index.html) and routes the mic to the native Oboe engine. */
public class MainActivity extends Activity {
    private static final int REQ_MIC = 7, REQ_FILE = 8;
    private WebView web;
    private ValueCallback<Uri[]> fileCb;
    private volatile int outDeviceId = 0;
    private volatile int lastSampleRate = 48000;
    private volatile boolean systemAec = false;     // speaker mode + the UI's "Sistem yankı engelleme": slow voice-call streams with the platform's canceller
    private volatile boolean autoSpeaker = true;    // switch profiles by itself when headphones come and go

    /** Headphones or other outputs plugged in / pulled out: tell the UI, which owns the speaker-mode setting. */
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] d) { routeChanged(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] d) { routeChanged(); }
    };

    /**
     * Fires just before the sound jumps from the headphones to the loudspeaker. The live vocal is muted right here; the
     * UI then restarts the engine with the loudspeaker profile and sends all parameters (including the mute) again.
     */
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            if (!autoSpeaker) return;
            NativeAudio.nSetParams(new String[]{"monMute"}, new double[]{1});
            if (web != null) web.postDelayed(MainActivity.this::routeChanged, 800);   // un-mutes if the route did not change after all
        }
    };

    private void routeChanged() { js("window.__canliRoute && window.__canliRoute(" + JSONObject.quote(currentRoute()) + ")"); }
    private File recWav;
    private File saveWav;
    private FileOutputStream saveOut;
    private MediaPlayer player;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(Color.parseColor("#07060d"));
        getWindow().setNavigationBarColor(Color.parseColor("#07060d"));
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#07060d"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage m) {
                Log.i("CanliTuneJS", m.message() + " @" + m.lineNumber());
                return true;
            }
            @Override public boolean onShowFileChooser(WebView w, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                try {
                    startActivityForResult(Intent.createChooser(i, "Dosya seç"), REQ_FILE);
                } catch (Exception e) {
                    fileCb = null;
                    return false;
                }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "CanliNative");
        setContentView(web);
        web.loadUrl("file:///android_asset/index.html");
        ((AudioManager) getSystemService(AUDIO_SERVICE)).registerAudioDeviceCallback(devices, null);
        registerReceiver(noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_FILE || fileCb == null) return;
        Uri[] r = (res == RESULT_OK && data != null && data.getData() != null) ? new Uri[]{data.getData()} : null;
        fileCb.onReceiveValue(r);
        fileCb = null;
    }

    @Override
    protected void onDestroy() {
        ((AudioManager) getSystemService(AUDIO_SERVICE)).unregisterAudioDeviceCallback(devices);
        unregisterReceiver(noisy);
        NativeAudio.nRecStop();
        NativeAudio.nStop();
        AudioProfile.leave(this);
        stopKeepAlive();
        AudioService.onStopRequested = null;
        stopPlayer();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code != REQ_MIC) return;
        boolean ok = false;   // the notification permission is optional; only the microphone decides
        for (int i = 0; i < perms.length && i < results.length; i++)
            if (Manifest.permission.RECORD_AUDIO.equals(perms[i])) ok = results[i] == PackageManager.PERMISSION_GRANTED;
        web.evaluateJavascript("window.__canliPerm && window.__canliPerm(" + ok + ")", null);
    }

    /** Keeps the engine and the microphone running while another app (a karaoke video…) is in front. */
    private void startKeepAlive() {
        try {
            AudioService.onStopRequested = () -> js("window.__canliStopped && window.__canliStopped()");
            Intent i = new Intent(this, AudioService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
        } catch (Exception e) {
            Log.e("CanliTune", "keep-alive service", e);
        }
    }

    private void stopKeepAlive() {
        try { stopService(new Intent(this, AudioService.class)); } catch (Exception ignored) {}
    }

    private void js(final String code) { runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); }); }

    /** Id of the phone's built-in microphone (0 = let the system choose). */
    private int builtInMicId() {
        AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS))
            if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) return d.getId();
        return 0;
    }

    /** "bluetooth" | "wired" | "usb" | "hdmi" | "speaker" | "" (not a listening device). */
    private static String kind(int t) {
        if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) return "bluetooth";
        if (Build.VERSION.SDK_INT >= 31 && (t == AudioDeviceInfo.TYPE_BLE_HEADSET || t == AudioDeviceInfo.TYPE_BLE_SPEAKER)) return "bluetooth";
        if (t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_WIRED_HEADSET
                || t == AudioDeviceInfo.TYPE_LINE_ANALOG || t == AudioDeviceInfo.TYPE_AUX_LINE) return "wired";
        if (t == AudioDeviceInfo.TYPE_USB_HEADSET || t == AudioDeviceInfo.TYPE_USB_DEVICE || t == AudioDeviceInfo.TYPE_DOCK) return "usb";
        if (t == AudioDeviceInfo.TYPE_HDMI || t == AudioDeviceInfo.TYPE_HDMI_ARC) return "hdmi";
        if (t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return "speaker";
        return "";
    }

    /** Device the sound goes to: the user's choice, else what Android prefers (bluetooth > wired/usb/hdmi > speaker). */
    private AudioDeviceInfo currentOutput() {
        AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
        AudioDeviceInfo best = null;
        int rank = 0;
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            String k = kind(d.getType());
            if (k.isEmpty()) continue;
            if (outDeviceId != 0) {
                if (d.getId() == outDeviceId) return d;
                continue;
            }
            int rk = k.equals("bluetooth") ? 3 : k.equals("speaker") ? 1 : 2;
            if (rk > rank) { rank = rk; best = d; }
        }
        return best;
    }

    private String currentRoute() {
        AudioDeviceInfo d = currentOutput();
        return d == null ? "speaker" : kind(d.getType());
    }

    /**
     * Starts (or restarts in place, a running take goes on) the engine with the profile for the current mode.
     * Default everywhere, loudspeaker included: the low-latency media streams; feedback is handled in the DSP core.
     * With the system canceller, the phone's own speaker uses Android's voice-call path. External speakers (Bluetooth,
     * AUX, HDMI) cannot be reached that way, so they stay on the media path and only the microphone side is cancelled.
     */
    private synchronized String startEngine() {
        AudioDeviceInfo out = currentOutput();
        boolean aec = systemAec, own = currentRoute().equals("speaker");
        int outId = aec ? (own || out == null ? 0 : out.getId()) : outDeviceId;
        if (aec && own) AudioProfile.enterSpeakerCall(this); else AudioProfile.leave(this);
        String r = NativeAudio.nStart(Build.VERSION.SDK_INT, builtInMicId(), outId, aec);
        if (aec && !r.contains("\"ok\":true")) {   // device refuses the voice-call streams: DSP protection alone
            Log.w("CanliTune", "AEC profile failed: " + r);
            AudioProfile.leave(this);
            aec = false;
            r = NativeAudio.nStart(Build.VERSION.SDK_INT, builtInMicId(), outDeviceId, false);
        }
        if (!r.contains("\"ok\":true")) { AudioProfile.leave(this); return r; }
        final boolean call = aec && own;
        runOnUiThread(() -> setVolumeControlStream(call ? AudioManager.STREAM_VOICE_CALL : AudioManager.STREAM_MUSIC));
        try {
            JSONObject o = new JSONObject(r);
            lastSampleRate = o.optInt("sr", 48000);
            o.put("aecOn", aec && AudioProfile.attach(o.optInt("session", -1)));   // is the canceller really running?
            r = o.toString();
        } catch (Exception e) {
            Log.e("CanliTune", "start result", e);
        }
        return r;
    }

    private File recDir() {
        File base = getExternalFilesDir(null);
        if (base == null) base = getFilesDir();
        File d = new File(base, "kayitlar");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    private File recFile(String name) {
        if (name == null || name.contains("/") || name.contains("..")) return null;
        File f = new File(recDir(), name);
        return f.isFile() ? f : null;
    }

    private void closeSave() {
        try { if (saveOut != null) saveOut.close(); } catch (Exception ignored) {}
        if (saveWav != null) saveWav.delete();
        saveOut = null;
        saveWav = null;
    }

    private void stopPlayer() {
        if (player != null) {
            try { player.stop(); } catch (Exception ignored) {}
            player.release();
            player = null;
        }
    }

    /** Methods callable from JavaScript as window.CanliNative.* (they run on a WebView binder thread). */
    private final class Bridge {
        @JavascriptInterface
        public String start() {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> requestPermissions(Build.VERSION.SDK_INT >= 33
                        ? new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}
                        : new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC));
                return "{\"ok\":false,\"err\":\"perm\"}";
            }
            String r = startEngine();
            if (!r.contains("\"ok\":true") && outDeviceId != 0) {  // chosen device vanished: fall back to the system default
                outDeviceId = 0;
                r = startEngine();
            }
            if (r.contains("\"ok\":true")) runOnUiThread(MainActivity.this::startKeepAlive);
            return r;
        }

        @JavascriptInterface
        public void stop() {
            NativeAudio.nStop();
            AudioProfile.leave(MainActivity.this);
            runOnUiThread(() -> { setVolumeControlStream(AudioManager.STREAM_MUSIC); stopKeepAlive(); });
        }

        /** Takes effect at the next start(); calling start() while running switches the profile in place. */
        @JavascriptInterface
        public void setSystemAec(boolean on) { systemAec = on; }

        @JavascriptInterface
        public void setAutoSpeaker(boolean on) { autoSpeaker = on; }

        /** Output devices the user can listen on: [{id, name, kind}] (id 0 = system default). */
        @JavascriptInterface
        public String outputs() {
            JSONArray a = new JSONArray();
            try {
                AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
                for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    String k = kind(d.getType());
                    if (k.isEmpty()) continue;
                    JSONObject o = new JSONObject();
                    o.put("id", d.getId());
                    o.put("kind", k);
                    o.put("name", String.valueOf(d.getProductName()));
                    a.put(o);
                }
            } catch (Exception e) {
                Log.e("CanliTune", "outputs", e);
            }
            return a.toString();
        }

        @JavascriptInterface
        public void setOutput(int id) { outDeviceId = id; }

        @JavascriptInterface
        public int getOutput() { return outDeviceId; }

        /** Kind of device currently used for listening. */
        @JavascriptInterface
        public String route() { return currentRoute(); }

        @JavascriptInterface
        public void setParams(String json) {
            try {
                JSONObject o = new JSONObject(json);
                String[] keys = new String[o.length()];
                double[] vals = new double[o.length()];
                int i = 0;
                for (Iterator<String> it = o.keys(); it.hasNext(); ) {
                    String k = it.next();
                    keys[i] = k;
                    vals[i] = o.optDouble(k, 0);
                    i++;
                }
                NativeAudio.nSetParams(keys, vals);
            } catch (Exception e) {
                Log.e("CanliTune", "bad params", e);
            }
        }

        @JavascriptInterface
        public void measure() { NativeAudio.nMeasure(); }

        @JavascriptInterface
        public String telemetry() {
            float[] t = NativeAudio.nTelemetry();
            StringBuilder b = new StringBuilder(220).append('[');
            for (int i = 0; i < t.length; i++) {
                if (i > 0) b.append(',');
                b.append(Float.isNaN(t[i]) || Float.isInfinite(t[i]) ? 0f : t[i]);
            }
            return b.append(']').toString();
        }

        // ---- backing track (decoded to PCM by the web layer) ----
        @JavascriptInterface
        public void beatBegin(double frames, double sampleRate) { NativeAudio.nBeatBegin((long) frames, sampleRate); }

        @JavascriptInterface
        public void beatChunk(String base64Int16Stereo) {
            try {
                NativeAudio.nBeatChunk(Base64.decode(base64Int16Stereo, Base64.DEFAULT));
            } catch (Exception e) {
                Log.e("CanliTune", "beat chunk", e);
            }
        }

        @JavascriptInterface
        public void beatCtl(int cmd, double v) { NativeAudio.nBeatCtl(cmd, v); }

        // ---- recordings ----
        /** mode 0 = voice + beat (karaoke), 1 = tuned voice only, 2 = raw mic (to be auto-tuned later). */
        @JavascriptInterface
        public boolean recStart(int mode) {
            String stamp = new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(new Date());
            String pre = mode == 1 ? "Vokal_" : mode == 2 ? "Ham_" : "VoxPulse_";
            recWav = new File(recDir(), pre + stamp + ".wav");
            return NativeAudio.nRecStart(recWav.getAbsolutePath(), mode);
        }

        // ---- reading a take back into the page (for offline auto-tune), in base64 pieces ----
        @JavascriptInterface
        public double recSize(String name) {
            File f = recFile(name);
            return f == null ? -1 : f.length();
        }

        @JavascriptInterface
        public String recRead(String name, double offset, int len) {
            File f = recFile(name);
            if (f == null || len <= 0) return "";
            try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
                long off = (long) offset;
                int n = (int) Math.max(0, Math.min((long) len, r.length() - off));
                byte[] b = new byte[n];
                r.seek(off);
                r.readFully(b);
                return Base64.encodeToString(b, Base64.NO_WRAP);
            } catch (Exception e) {
                Log.e("CanliTune", "recRead", e);
                return "";
            }
        }

        // ---- saving a take made in the page (16-bit stereo WAV), converted to .m4a like live takes ----
        @JavascriptInterface
        public boolean saveBegin(String name) {
            closeSave();
            String base = name == null ? "" : name.replaceAll("[^A-Za-z0-9._-]", "_");
            if (base.isEmpty() || base.startsWith(".")) base = "Tuned_" + System.currentTimeMillis();
            if (!base.endsWith(".wav")) base += ".wav";
            try {
                saveWav = new File(recDir(), base);
                saveOut = new FileOutputStream(saveWav);
                return true;
            } catch (Exception e) {
                Log.e("CanliTune", "saveBegin", e);
                closeSave();
                return false;
            }
        }

        @JavascriptInterface
        public boolean saveChunk(String base64) {
            if (saveOut == null) return false;
            try {
                saveOut.write(Base64.decode(base64, Base64.DEFAULT));
                return true;
            } catch (Exception e) {
                Log.e("CanliTune", "saveChunk", e);
                return false;
            }
        }

        /** Finishes the file and encodes it in the background; window.__canliRecDone(name) fires when ready. */
        @JavascriptInterface
        public void saveEnd(final int sampleRate) {
            final File wav = saveWav;
            try { if (saveOut != null) saveOut.close(); } catch (Exception ignored) {}
            saveOut = null;
            saveWav = null;
            if (wav == null) return;
            new Thread(() -> {
                String name = wav.getName();
                File m4a = new File(wav.getParentFile(), name.replace(".wav", ".m4a"));
                if (M4aEncoder.encode(wav, m4a, sampleRate)) {
                    wav.delete();
                    name = m4a.getName();
                }
                js("window.__canliRecDone && window.__canliRecDone(" + JSONObject.quote(name) + ")");
            }).start();
        }

        /** Stops, then converts to .m4a in the background; calls window.__canliRecDone(name) when ready. */
        @JavascriptInterface
        public void recStop() {
            final long frames = NativeAudio.nRecStop();
            final File wav = recWav;
            final int sr = lastSampleRate;
            recWav = null;
            if (wav == null) return;
            new Thread(() -> {
                String name = wav.getName();
                if (frames < sr / 4) {
                    wav.delete();
                    name = "";
                } else {
                    File m4a = new File(wav.getParentFile(), name.replace(".wav", ".m4a"));
                    if (M4aEncoder.encode(wav, m4a, sr)) {
                        wav.delete();
                        name = m4a.getName();
                    }
                }
                js("window.__canliRecDone && window.__canliRecDone(" + JSONObject.quote(name) + ")");
            }).start();
        }

        @JavascriptInterface
        public String recList() {
            JSONArray a = new JSONArray();
            try {
                File[] fs = recDir().listFiles();
                if (fs != null) {
                    Arrays.sort(fs, (x, y) -> Long.compare(y.lastModified(), x.lastModified()));
                    for (File f : fs) {
                        if ((recWav != null && f.equals(recWav)) || (saveWav != null && f.equals(saveWav))) continue;
                        JSONObject o = new JSONObject();
                        o.put("name", f.getName());
                        o.put("kb", f.length() / 1024);
                        o.put("t", f.lastModified());
                        a.put(o);
                    }
                }
            } catch (Exception e) {
                Log.e("CanliTune", "recList", e);
            }
            return a.toString();
        }

        @JavascriptInterface
        public boolean recDelete(String name) {
            File f = recFile(name);
            return f != null && f.delete();
        }

        @JavascriptInterface
        public boolean recShare(String name) {
            File f = recFile(name);
            if (f == null) return false;
            try {
                Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", f);
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType(name.endsWith(".m4a") ? "audio/mp4" : "audio/wav");
                i.putExtra(Intent.EXTRA_STREAM, uri);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent ch = Intent.createChooser(i, "Kaydı paylaş");
                ch.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(ch));
                return true;
            } catch (Exception e) {
                Log.e("CanliTune", "share", e);
                return false;
            }
        }

        /** Plays a recording through the normal media path; window.__canliPlayDone() fires at the end. */
        @JavascriptInterface
        public boolean recPlay(String name) {
            final File f = recFile(name);
            if (f == null) return false;
            runOnUiThread(() -> {
                stopPlayer();
                try {
                    player = new MediaPlayer();
                    player.setDataSource(f.getAbsolutePath());
                    player.setOnCompletionListener(mp -> { stopPlayer(); js("window.__canliPlayDone && window.__canliPlayDone()"); });
                    player.prepare();
                    player.start();
                } catch (Exception e) {
                    Log.e("CanliTune", "play", e);
                    stopPlayer();
                    js("window.__canliPlayDone && window.__canliPlayDone()");
                }
            });
            return true;
        }

        @JavascriptInterface
        public void recPlayStop() { runOnUiThread(MainActivity.this::stopPlayer); }
    }
}
