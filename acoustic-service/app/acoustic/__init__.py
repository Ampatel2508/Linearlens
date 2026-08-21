# app/acoustic package
#
# PORT DEVIATION vs call-analyzer/app/acoustic/__init__.py: emotion_recognizer is
# imported FIRST, before conversation_analyzer pulls in librosa and openSMILE.
#
# emotion_recognizer installs five Windows compatibility patches at import time, and
# two of them (sys.modules["torchvision"] = None, and the speechbrain LazyModule path
# fix) only take effect if nothing has already imported torch/torchvision/speechbrain.
# Today neither librosa nor openSMILE imports torch, so the original order happened to
# work - but that is an accident of their current dependency trees, not a guarantee.
# Importing the patch module first makes the invariant hold regardless.
from . import emotion_recognizer  # noqa: F401  (import order is load-bearing)
from .conversation_analyzer import analyze_conversation
