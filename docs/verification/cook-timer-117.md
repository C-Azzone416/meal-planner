# Cook timer reproduction (#117)

Initial reproduction: 2026-12-11 UTC. Develop fetched at `ee36f2716dda9fa7cf1da60f75b7bb2a13123986`.

The authenticated private Preview at `https://athome-meals-dev.vercel.app` reports `buildSha=c4f6c947e721657c2029ca7d2a2b42f098743a74` and `environment=preview` in `/framebriar-build.json`. This differs from develop. Comparing `web/src/pages/CookPage.tsx` between these two commits produces an empty diff: both render a static timer badge within the cooking-step checkbox label, with no timer Start handler.

## Observed Preview behavior before the fix

Desktop Chrome installed version: 158.0.8127.109, native macOS browser. An existing authorized Preview test session was used; no authentication or protection settings changed. Only a new synthetic recipe was created or edited.

1. Open the real `/recipes/new` editor, enter “Synthetic timer check 117”, one synthetic ingredient and one cook step, set its timer to `0.05` minutes (three seconds), then explicitly Save.
2. Add this synthetic recipe to the empty Thursday. Follow its Week link and the real **Cook tonight** link to `/cook?day=4`.
3. Observe **Timer 0:03**. There is no Start control. Clicking the timer badge checks the cooking step and displays **All steps done**, without starting a countdown.
4. Restore the synthetic step to unchecked. Switch to another tab and return: the badge remains **0:03**, with no timer completion cue.

Failure stage: **Start is absent**. Countdown, timer completion and audio are consequently unreachable; this does not establish a separate background-throttling or audio regression. The cooking-step “All steps done” message is not a timer-completion signal.

The temporary dinner was removed from Thursday, restoring that night to Open and the original three planned nights. The explicitly named synthetic account recipe `cbda283d-f440-4314-b56a-2b13c840c9e5` remains for follow-up. No other recipe content was used for the test. Native screenshots and accessibility observations remain in the private task transcript; they are not uploaded because the browser chrome includes unrelated tabs.

## Verification limits and merge gates

Native Safari reached Vercel sign-in, so protected mobile/WebKit verification remains unperformed. Do not copy Chrome sessions, introduce a bypass credential, weaken protection or call a login-page response a successful app check. Local WebKit emulation and synthetic mocked-account browser fixtures do not establish physical iPhone background, audio or lock-screen behavior.

The fix must provide separate timer controls, accurate deadline-based elapsed time after throttling/background, visible completion without relying on audio, account-scoped state, and no accidental cooking-step completion. Independent non-author sign-off, green exact-SHA CI and protected Preview evidence on the exact fixed candidate are mandatory before develop merge. No main merge, Production action, frozen #111/#112 change or #55 activation is authorized.
