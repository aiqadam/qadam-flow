---
"@aiqadam/qadam-subflows": minor
---

Queue-mode **Call Flow** and **Call Flow for Each** now send the calling engine's own token in the `ap-parent-run-token` header with every sub-flow request, so the server can prove which run is calling a callable flow (ADR-0007, #1067). A server with that check refuses a call without the token from a step pinned to this version or later, and strips the header before the sub-flow's run receives the request. Re-publish a parent flow on this version to move its Call Flow steps off the legacy proof. This version needs Qadam Flow 2.0.0, or a build of `main` from `2.0.0-main.2629` on, the first with that check (`minimumSupportedRelease`, ADR-0008): an older server would not strip the header and would store the token with the sub-flow's request.
