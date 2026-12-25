package com.canlitune.app;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.AutomaticGainControl;
import android.media.audiofx.NoiseSuppressor;
import android.os.Build;
import android.util.Log;

/**
 * System side of the loudspeaker profile: AudioManager communication mode (needed by the echo canceller) with the sound
 * kept on the loudspeaker, and the capture effects of the current audio session. {@link #leave} undoes everything.
 */
final class AudioProfile {
    private static final String TAG = "CanliTune";
    private static boolean inCall;
    private static AcousticEchoCanceler aec;
    private static NoiseSuppressor ns;
    private static AutomaticGainControl agc;

    private AudioProfile() {}

    /** Communication mode + loudspeaker (without this Android would route a voice call to the earpiece). */
    static synchronized void enterSpeakerCall(Context c) {
        AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
        try {
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            inCall = true;
            if (Build.VERSION.SDK_INT >= 31) {
                for (AudioDeviceInfo d : am.getAvailableCommunicationDevices())
                    if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) { am.setCommunicationDevice(d); break; }
            } else {
                am.setSpeakerphoneOn(true);
            }
        } catch (Exception e) {
            Log.e(TAG, "communication mode", e);
        }
    }

    /** Echo canceller on; noise suppressor and AGC off, because they treat held notes as noise and pump the level. */
    static synchronized boolean attach(int session) {
        release();
        if (session <= 0) return false;
        try {
            if (NoiseSuppressor.isAvailable() && (ns = NoiseSuppressor.create(session)) != null) ns.setEnabled(false);
            if (AutomaticGainControl.isAvailable() && (agc = AutomaticGainControl.create(session)) != null) agc.setEnabled(false);
            if (AcousticEchoCanceler.isAvailable() && (aec = AcousticEchoCanceler.create(session)) != null) {
                aec.setEnabled(true);
                return aec.getEnabled();
            }
        } catch (Exception e) {
            Log.e(TAG, "capture effects", e);
        }
        return false;
    }

    /** Back to normal media audio. Safe to call at any time. */
    static synchronized void leave(Context c) {
        release();
        if (!inCall) return;
        inCall = false;
        AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
        try {
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice(); else am.setSpeakerphoneOn(false);
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception e) {
            Log.e(TAG, "normal mode", e);
        }
    }

    private static void release() {
        if (aec != null) { aec.release(); aec = null; }
        if (ns != null) { ns.release(); ns = null; }
        if (agc != null) { agc.release(); agc = null; }
    }
}
