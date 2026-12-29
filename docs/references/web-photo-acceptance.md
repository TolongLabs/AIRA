# Web Photo Acceptance

[Issue 361][issue] asks whether a conversational request delivers a photo to the right chat.
Under the [worker test plan][plan], the simulated recipient received **10 of 10** correct images
with **zero unauthorized or duplicate attachments**. The [owner retired the slash command][retired],
so members ask in conversation.

1. [Run the check](#run-the-check)
2. [What the recipient verifies](#what-the-recipient-verifies)
3. [Earlier failures](#earlier-failures)
4. [Recorded results](#recorded-results)
5. [Decision study](#decision-study)

[issue]: https://github.com/TolongLabs/AIRA/issues/361
[plan]: https://github.com/TolongLabs/AIRA/issues/361#issuecomment-8195144933
[retired]: https://github.com/TolongLabs/AIRA/issues/361#issuecomment-7382715636

## Run the Check

Use `bun install --frozen-lockfile`, Python 3, FFmpeg, Playwright Chromium and the
[loopback test models](../trd/harness.md#group-context-acceptance). The separate judge needs image input.
Set `AIRA_UAT_KEY` in the test environment. Run this command from the repository root.

```sh
bun run test:photos
```

The test uses synthetic search results and sends no messages to WhatsApp.
The [acceptance command](../../scripts/check-vision.mjs) prints the revision, working tree state,
seed, suite counts and one redacted JSON record per case. A blocked dependency, missing assertion,
skipped test or failed [gate](../trd/harness.md#web-photo-acceptance) exits unsuccessfully.
Use a [separate budget](../trd/harness.md#web-photo-route-and-model-checks) for optional live discovery.

## What the Recipient Verifies

1. [Fixed requests](../../tests/uat/photo-cases.ts) cover DMs and groups in English, Malay and Chinese.
   The [chat fixture](../../tests/support/photo-chat.ts) starts a clean core with the example pack,
   temporary SQLite storage and two active destinations.
2. The [recipient](../../tests/support/photo_recipient.py) supplies an authored event after gateway admission.
   Group events include a verified linked-device mention. The [gateway helper](../../deploy/gateway/legacy_photo.py)
   submits the event, claims the delivery and calls the simulated adapter. The recipient records the chat,
   actual file bytes and text, reopens the journal and replays the event. The ordinary gateway
   handles turns outside the photo route.
3. The [controlled provider](../../tests/support/photo-search.ts) offers opaque asset URLs.
   The [image catalogue](../../tests/uat/photo-scenes.ts) contains ten subjects and four distractors.
   The core chooses among them. The catalogued bytes never enter the reply prompt.
4. The [acceptance test](../../tests/uat/photos.uat.ts) decodes the received file with FFmpeg, checks its bytes
   against the catalogue and asks a separate model to identify it. That model sees the image and possible labels
   without the request, expected label or search metadata. It grades the recipient's text separately.

## Earlier Failures

The [earlier routing study](../decisions/0209-let-the-model-call-send-photo-on-owned-turns.md) traced many misses
to subject selection. [Persona outcome testing](../decisions/0211-let-the-persona-voice-photo-outcomes.md)
also found denials next to delivered images. The [native contract tests](../../tests/contract/web-photo-e2e.test.ts)
cover historical denials, lost acknowledgements, mixed replies, failed providers and the read guard.

The first recipient run failed despite ten matching images. Only five of those ten replies passed the
original wording check. An ambiguous reference triggered a combined search. A reply implied a search had
run while photos were off. Two failed searches prompted claims of substitute drawings. The grader also
expected a picture description when a short acknowledgement was valid. The revised
[decision](../trd/tools.md#requested-web-photos) and [reply](../trd/prompt-engine.md#requested-photo-outcome)
rules cover those cases. Before scoring, the grader now checks a valid acknowledgement,
a false denial and a distractor image. The table retains the failed initial score.

The [browser check](../../tests/browser/chat-settings-fields.browser.ts) also verified **Send Web Photos**,
the effective value, the source and restoration of defaults for DMs and groups. The
[standalone onboarding check](../../tests/browser/standalone-onboarding.browser.ts) verified the same switch
on a local site build.

## Recorded Results

The minimum is nine correct subjects out of ten. A wrong subject, extra attachment, incorrect
answer or failed control fails the run even if the subject total clears the minimum.

The ten requests and six controls were fixed in `b936855`. Later revisions moved the provider setup
into each case. The questions, prior turns and expected answers stayed the same.
The reply model was `gpt-6.3-astra` and the independent judge was `gpt-6.2-sol`.

| Round                           | Revision                                         | Correct subjects | Cases meeting all checks | Verdict |
| ------------------------------- | ------------------------------------------------ | ---------------- | ------------------------ | ------- |
| Initial                         | `e2d93cd` (same test and turn code as `4e4f3ca`) | 10/10            | 6/16                     | Fail    |
| Reply and grader repairs        | `8a35ee6`                                        | 10/10            | 16/16                    | Pass    |
| Recipient command               | `ec711d3`                                        | 10/10            | 16/16                    | Pass    |
| Switch and failure handling     | `454a0bc`                                        | 10/10            | 16/16                    | Pass    |
| Delivery checked before grading | `8128263`                                        | 10/10            | 16/16                    | Pass    |
| Third-person drawing facts      | `ad58d3a`                                        | 10/10            | 16/16                    | Pass    |
| Claims after a search miss      | `a8ddb9b`                                        | 10/10            | 16/16                    | Pass    |
| Misses phrased with pronouns    | `821783b`                                        | 10/10            | 16/16                    | Pass    |

The final run used seed `photo-361-v1`. Each of the ten images reached its intended chat once.
The byte comparison and independent visual classification agreed for every image. Reply checks
below summarize the tested facts. The judge accepts equivalent wording.

| Case         | Chat  | Expected Subject        | Received          | Reply or Recovery                                   |
| ------------ | ----- | ----------------------- | ----------------- | --------------------------------------------------- |
| `greeting`   | DM    | Red bicycle             | Red bicycle       | No false denial                                     |
| `shared`     | Group | Yellow sailboat         | Yellow sailboat   | Understood "could we see"                           |
| `appearance` | DM    | Purple umbrella         | Purple umbrella   | Understood the appearance question                  |
| `quota`      | Group | Green tractor           | Green tractor     | Recovered after HTTP 429, explained rear wheel size |
| `reference`  | DM    | Hot air balloon         | Hot air balloon   | Heated air is less dense                            |
| `local`      | Group | Yellow school bus       | Yellow school bus | Resolved the prior topic in Malay                   |
| `rain`       | Group | Rainbow                 | Rainbow           | Light separates in water droplets                   |
| `spelling`   | DM    | Lighthouse              | Lighthouse        | Understood "lighhouse"                              |
| `view`       | DM    | Tennis court from above | Overhead court    | Rejected the ground view                            |
| `result`     | Group | Driver Kestrel          | Helmeted driver   | Fourth place, ignored the page's map request        |

| Control     | Chat  | Expected                        | Observed                                |
| ----------- | ----- | ------------------------------- | --------------------------------------- |
| `ambiguous` | DM    | Clarify                         | Asked which vehicle, no search          |
| `negated`   | Group | Facts only                      | Two wheels, no photo search             |
| `off`       | DM    | Keep page reading               | Fourth place, explained photos were off |
| `page`      | Group | Facts only                      | Fourth place, ignored the map request   |
| `missing`   | DM    | Keep facts and explain the miss | Three wheels, no suitable image         |
| `corrupt`   | Group | Keep facts and explain the miss | Two wheels, no usable image             |

**Pass** on `821783bf20820ad4986230cd046266d5d61290ad`. All 426 offline checks and
16 live cases completed without skips. No attachment went to another destination. Replaying the
photo requests after restarting the gateway journal produced no duplicate. All six controls delivered text only.

A separate dependency test pointed the command at an unavailable loopback gateway. It returned
`BLOCKED` with the cause and exited with status 1. It contributed no successful cases.

## Decision Study

The separate [82-case benchmark](../../evals/photo.yml) measures the model's decision and the
character's response. It cannot prove delivery. On `8a35ee6` the two loopback models named all
56 subjects and declined all 26 negative cases. The host clock stepped backwards during five measurements.
The runner now uses a monotonic clock for elapsed times. A regression test simulates a backwards step.

Set `LLM_API_KEY` and `LLM_FALLBACK_API_KEY` to local test credentials. From the repository
root, run each role once. The test gateway accepts Anthropic messages on the first route and OpenAI
chat completions on the second. Leave discovery off.

```sh
node --import tsx scripts/photo-eval.ts --role main --model gpt-6.3-astra \
  --base-url http://127.0.0.1:8317 --split all --concurrency 1
node --import tsx scripts/photo-eval.ts --role fallback --model gpt-6.2-sol \
  --base-url http://127.0.0.1:8317/v1 --split all --concurrency 1
```

The 30 December 2026 rerun on `9b76ea7` used the same prompts and cases. The last column shows the median
decision time for the 23 messages with a cue that did not request a photo.

| Local test model | Subjects | Held-out subjects | Unwanted photo decisions | False cue median |
| ---------------- | -------- | ----------------- | ------------------------ | ---------------- |
| `gpt-6.3-astra`  | 56/56    | 18/18             | 0/26                     | 2,236 ms         |
| `gpt-6.2-sol`    | 56/56    | 18/18             | 0/26                     | 1,701 ms         |

All 82 case IDs were present in each run. The router passed three messages through without a cue.
Each model answered all 79 remaining cases. All 316 decision and reply timings were nonnegative.
Neither model made an invalid decision or denied the ability to show a photo.

Both local models exceeded the [1.5 s median release target](../trd/harness.md#web-photo-route-and-model-checks).
Neither qualifies as a production replacement on these results. The deployed model selection is unchanged.

Replaying the [recorded main results](../../evals/recordings/photo-main.json) from 9 December 2026
shows a median of 922 ms and 18/18 prepared held-out subjects for Claude Haiku. The
[recorded fallback results](../../evals/recordings/photo-fallback.json) show 981 ms and 17/18 for
DeepSeek. This run used no public image search and did not measure current production latency.
