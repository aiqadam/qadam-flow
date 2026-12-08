---
"@aiqadam/qadams-framework": minor
---

`minimumSupportedRelease` may be a snapshot `x.y.z-main.<n>` of the next platform release (ADR-0008). The framework now keeps such a floor as declared; before, it replaced anything but `x.y.z` with its own floor `0.82.0`, which would have offered the qadam to releases it does not support.
