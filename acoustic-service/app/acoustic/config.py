# Audio loading
TARGET_SAMPLE_RATE = 16000  # 16 kHz standard sample rate for speech processing
MONO = True                # Downmix stereo audio to mono before analysis

# Pitch detection (librosa.pyin) bounds - covers typical human speech.
# Adjust if you're analyzing music, animal sounds, etc.
PITCH_FMIN_HZ = 65.0    # ~ C2, lower bound for low male voices
PITCH_FMAX_HZ = 2093.0  # ~ C7, upper bound to be generous for high voices

# Frame settings for framewise features (RMS, spectral centroid, ZCR)
FRAME_LENGTH = 2048
HOP_LENGTH = 512

# File validation
# Include .mp4 containers (audio-only or with video) so uploaded MP4s are accepted.
#
# PORT DEVIATION vs call-analyzer/app/acoustic/config.py:
#   - Added ".webm". AnalysisConfigService.allowedAudioExtensions in the NestJS
#     caller accepts .webm, so without it a .webm upload passed Nest validation
#     and then failed here -> acoustic silently unavailable for a format the
#     product claims to support.
#   - Dropped the bare "m4a" entry (missing leading dot). It could never match
#     Path(...).suffix and was a dead duplicate of ".m4a".
ALLOWED_EXTENSIONS = {".wav", ".mp3", ".flac", ".ogg", ".m4a", ".mp4", ".aac", ".webm"}
MAX_FILE_SIZE_MB = 200  # Sync with main app config

# --- Speech rate thresholds (words per minute) ---
WPM_SLOW_THRESHOLD = 100    # below this => "Slow"
WPM_FAST_THRESHOLD = 160    # above this => "Fast"; between => "Normal"

# --- Pause detection ---
# Pauses shorter than this (seconds) are treated as noise/rounding, not a real gap
MIN_PAUSE_DURATION_SEC = 0.05

# --- Voice quality (openSMILE) ---
# eGeMAPSv02 functionals can be unreliable on very short segments; below this
# duration we still attempt extraction but flag results as low-confidence.
MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC = 0.25
