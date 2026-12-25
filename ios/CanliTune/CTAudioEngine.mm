#import "CTAudioEngine.h"
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#include <vector>
#include "NativeBridge.hpp"

// Everything the real-time render callback touches lives here; allocated before start.
struct CTRenderState {
  AudioUnit unit = nullptr;
  canlitune::NativeBridge bridge;
  std::vector<float> in, L, R;
  AudioBufferList inList;  // one mono buffer pointing at `in`
  UInt32 maxFrames = 4096;
};

static OSStatus RenderCB(void *ref, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *ts,
                         UInt32 bus, UInt32 frames, AudioBufferList *io) {
  CTRenderState *st = (CTRenderState *)ref;
  if (frames > st->maxFrames) {  // never expected; fail silent rather than allocate
    for (UInt32 b = 0; b < io->mNumberBuffers; b++) memset(io->mBuffers[b].mData, 0, io->mBuffers[b].mDataByteSize);
    return noErr;
  }
  st->inList.mNumberBuffers = 1;
  st->inList.mBuffers[0].mNumberChannels = 1;
  st->inList.mBuffers[0].mDataByteSize = frames * sizeof(float);
  st->inList.mBuffers[0].mData = st->in.data();
  OSStatus err = AudioUnitRender(st->unit, flags, ts, 1, frames, &st->inList);
  if (err != noErr) memset(st->in.data(), 0, frames * sizeof(float));
  float *outL = (float *)io->mBuffers[0].mData;
  float *outR = io->mNumberBuffers > 1 ? (float *)io->mBuffers[1].mData : nullptr;
  st->bridge.render(st->in.data(), outL, outR, (int)frames);
  for (UInt32 i = 0; i < frames; i++) {  // monitor mute / feedback cut; exactly 1 otherwise
    const float g = st->bridge.monitorGain();
    outL[i] *= g; if (outR) outR[i] *= g;
  }
  return noErr;
}

@implementation CTAudioEngine {
  CTRenderState *_st;
  BOOL _running;
  BOOL _speaker;     // the UI's speaker mode
  BOOL _voice;       // running with Apple's echo canceller (VoiceProcessingIO)?
  double _sr;
}

- (instancetype)init {
  if ((self = [super init])) {
    _st = new CTRenderState();
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(routeChanged:) name:AVAudioSessionRouteChangeNotification object:nil];
    [nc addObserver:self selector:@selector(interrupted:) name:AVAudioSessionInterruptionNotification object:nil];
    [nc addObserver:self selector:@selector(mediaReset:) name:AVAudioSessionMediaServicesWereResetNotification object:nil];
  }
  return self;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [self teardown];
  delete _st;
}

static NSString *ErrJSON(NSString *e) { return [NSString stringWithFormat:@"{\"ok\":false,\"err\":\"%@\"}", e]; }

- (void)startWithCompletion:(void (^)(NSString *))completion {
  AVAudioSession *s = AVAudioSession.sharedInstance;
  [s requestRecordPermission:^(BOOL granted) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (!granted) { completion(ErrJSON(@"Mikrofon izni yok (Ayarlar → CanlıTune → Mikrofon)")); return; }
      completion([self startNow]);
    });
  }];
}

/// YES when the sound leaves the phone's own speaker. (Before the session is active the route can still be the
/// earpiece; the DefaultToSpeaker option turns that into the loudspeaker.)
- (BOOL)onOwnSpeaker {
  for (AVAudioSessionPortDescription *p in AVAudioSession.sharedInstance.currentRoute.outputs)
    if (![p.portType isEqualToString:AVAudioSessionPortBuiltInSpeaker] && ![p.portType isEqualToString:AVAudioSessionPortBuiltInReceiver]) return NO;
  return YES;
}
- (BOOL)wantsVoiceProcessing { return _speaker || [self onOwnSpeaker]; }

- (NSString *)startNow {
  [self teardown];
  AVAudioSession *s = AVAudioSession.sharedInstance;
  NSError *e = nil;
  // Headphones: Measurement mode + RemoteIO, no system voice processing (AGC/NS/AEC) → lowest latency, uncoloured signal.
  // Loudspeaker: VoiceChat mode + VoiceProcessingIO, Apple's echo canceller takes the speaker sound out of the mic.
  _voice = [self wantsVoiceProcessing];
  [s setCategory:AVAudioSessionCategoryPlayAndRecord
            mode:_voice ? AVAudioSessionModeVoiceChat : AVAudioSessionModeMeasurement
         options:AVAudioSessionCategoryOptionDefaultToSpeaker | AVAudioSessionCategoryOptionAllowBluetoothA2DP
           error:&e];
  if (e) return ErrJSON(e.localizedDescription);
  [s setPreferredSampleRate:48000 error:nil];
  [s setPreferredIOBufferDuration:128.0 / 48000.0 error:nil];  // iOS rounds to its nearest supported size
  [s setActive:YES error:&e];
  if (e) return ErrJSON(e.localizedDescription);
  double sr = _sr = s.sampleRate;

  AudioComponentDescription d = {kAudioUnitType_Output, _voice ? kAudioUnitSubType_VoiceProcessingIO : kAudioUnitSubType_RemoteIO, kAudioUnitManufacturer_Apple, 0, 0};
  AudioComponent comp = AudioComponentFindNext(NULL, &d);
  if (!comp || AudioComponentInstanceNew(comp, &_st->unit) != noErr) return ErrJSON(@"Ses birimi açılamadı");
  UInt32 one = 1;
  AudioUnitSetProperty(_st->unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &one, sizeof one);
  AudioUnitSetProperty(_st->unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &one, sizeof one);

  if (_voice) {  // echo cancelling only: AGC would pump the level of held notes
    UInt32 off = 0;
    AudioUnitSetProperty(_st->unit, kAUVoiceIOProperty_VoiceProcessingEnableAGC, kAudioUnitScope_Global, 1, &off, sizeof off);
  }

  AudioStreamBasicDescription f = {0};
  f.mSampleRate = sr; f.mFormatID = kAudioFormatLinearPCM;
  f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved;
  f.mBytesPerPacket = 4; f.mFramesPerPacket = 1; f.mBytesPerFrame = 4; f.mBitsPerChannel = 32;
  f.mChannelsPerFrame = _voice ? 1 : 2;  // the voice unit plays mono; RenderCB handles both
  AudioUnitSetProperty(_st->unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &f, sizeof f);   // to speaker
  f.mChannelsPerFrame = 1;
  AudioUnitSetProperty(_st->unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &f, sizeof f);  // from mic

  UInt32 maxF = 4096;
  AudioUnitSetProperty(_st->unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxF, sizeof maxF);
  _st->maxFrames = maxF;
  _st->in.assign(maxF, 0.f); _st->L.assign(maxF, 0.f); _st->R.assign(maxF, 0.f);
  _st->bridge.prepare(sr, (int)maxF);
  _st->bridge.framesPerBurst.store((float)lround(s.IOBufferDuration * sr));

  AURenderCallbackStruct cb = {RenderCB, _st};
  AudioUnitSetProperty(_st->unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb, sizeof cb);
  if (AudioUnitInitialize(_st->unit) != noErr) { [self teardown]; return ErrJSON(@"AudioUnit başlatılamadı"); }
  if (AudioOutputUnitStart(_st->unit) != noErr) { [self teardown]; return ErrJSON(@"Ses başlatılamadı"); }
  _running = YES;
  return [NSString stringWithFormat:@"{\"ok\":true,\"sr\":%.0f,\"burst\":%.0f,\"inLat\":%.2f,\"aec\":%@,\"aecOn\":%@,\"route\":\"%@\"}", sr, s.IOBufferDuration * sr,
                                    (s.inputLatency + s.IOBufferDuration) * 1000, _voice ? @"true" : @"false", _voice ? @"true" : @"false",
                                    [self onOwnSpeaker] ? @"speaker" : @"wired"];
}

- (void)teardown {
  if (_st->unit) {
    AudioOutputUnitStop(_st->unit);
    AudioUnitUninitialize(_st->unit);
    AudioComponentInstanceDispose(_st->unit);
    _st->unit = nullptr;
  }
}

- (void)stop {
  _running = NO;
  [self teardown];
  [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
}

- (void)setParams:(NSDictionary<NSString *, id> *)params {
  for (NSString *k in params) {
    id v = params[k];
    if (![v respondsToSelector:@selector(doubleValue)]) continue;
    int idx = canlitune::paramIdFromName(k.UTF8String);
    if (idx >= 0) _st->bridge.pushParam(idx, [v doubleValue]);
    if (idx == canlitune::P_SPEAKER) _speaker = [v doubleValue] != 0;
  }
  if (_running && [self wantsVoiceProcessing] != _voice)  // speaker mode switched while running: rebuild with the other unit
    dispatch_async(dispatch_get_main_queue(), ^{ if (self->_running && [self wantsVoiceProcessing] != self->_voice) [self startNow]; });
}

- (void)measure { _st->bridge.requestMeasure(); }

- (NSArray<NSNumber *> *)telemetry {
  float t[12];
  _st->bridge.readTelemetry(t);
  AVAudioSession *s = AVAudioSession.sharedInstance;
  NSMutableArray *a = [NSMutableArray arrayWithCapacity:18];
  for (int i = 0; i < 12; i++) [a addObject:@(std::isfinite(t[i]) ? t[i] : 0.f)];
  [a addObject:@(s.sampleRate)];
  [a addObject:@(lround(s.IOBufferDuration * s.sampleRate))];
  [a addObject:@((s.outputLatency + s.IOBufferDuration) * 1000)];
  [a addObject:@((s.inputLatency + s.IOBufferDuration) * 1000)];
  [a addObject:@(_voice ? 1 : 0)];
  [a addObject:@([self onOwnSpeaker] ? 1 : 0)];
  return a;
}

// Headphones in/out, Bluetooth, sample-rate changes: rebuild the unit at the new format.
- (void)routeChanged:(NSNotification *)n {
  if (!_running) return;
  // startNow itself changes the category/mode, which is reported here too: rebuild only if something really changed
  NSUInteger why = [n.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue];
  if (why == AVAudioSessionRouteChangeReasonCategoryChange && [self wantsVoiceProcessing] == _voice && AVAudioSession.sharedInstance.sampleRate == _sr) return;
  dispatch_async(dispatch_get_main_queue(), ^{ if (self->_running) [self startNow]; });
}
- (void)interrupted:(NSNotification *)n {
  NSUInteger type = [n.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
  if (type == AVAudioSessionInterruptionTypeEnded && _running)
    dispatch_async(dispatch_get_main_queue(), ^{ [self startNow]; });
}
- (void)mediaReset:(NSNotification *)n {
  if (_running) dispatch_async(dispatch_get_main_queue(), ^{ [self startNow]; });
}
@end
