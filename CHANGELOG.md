# Changelog

## [1.9.0](https://github.com/TolongLabs/AIRA/compare/v1.8.0...v1.9.0) (2026-12-09)


### Features

* **cli:** pair and revoke web photo capability ([ba398da](https://github.com/TolongLabs/AIRA/commit/ba398dac6685f83fc238f5713e3a3a9f7961ac89))
* **gateway:** attach verified native photo routes ([ba1d21f](https://github.com/TolongLabs/AIRA/commit/ba1d21fa8e3f3bb14b5960453f1cc37896477d95))
* **gateway:** seal and settle native photos ([45d782c](https://github.com/TolongLabs/AIRA/commit/45d782c1e0ad635c72dc982cf70460ba0a0f307b))
* **models:** force a named tool on request ([87b3992](https://github.com/TolongLabs/AIRA/commit/87b3992449f74e08757057639abb0c543e8d87aa))
* orchestrate owned native photo turns ([628d5bb](https://github.com/TolongLabs/AIRA/commit/628d5bb2a12f1edad4ff7df42fc426badfdbf437))
* **photo:** add the photo cue and decision step ([b5ed8d2](https://github.com/TolongLabs/AIRA/commit/b5ed8d29e56427743519855e688f89ef3e4b854b))
* **photo:** let the model name photo subjects ([03c8513](https://github.com/TolongLabs/AIRA/commit/03c8513db4b838e72c4a0857cf62452435a85036))
* **photo:** let the persona voice photo outcomes ([74b2416](https://github.com/TolongLabs/AIRA/commit/74b24167f3078a36e2820a05a6b463809bb79016))
* **site:** add textured gradient palettes ([c5836e8](https://github.com/TolongLabs/AIRA/commit/c5836e821c6683da27db5c2d0ceeb5670c07908c)), closes [#453](https://github.com/TolongLabs/AIRA/issues/453)
* **site:** expose outbound web photo setting ([9189d9f](https://github.com/TolongLabs/AIRA/commit/9189d9f208bbbd7b683bccfe3468470266e10b46))
* **site:** tint reading surfaces by palette ([f05b96c](https://github.com/TolongLabs/AIRA/commit/f05b96cc4888c59f1069450842ee596a3ad76b8c)), closes [#456](https://github.com/TolongLabs/AIRA/issues/456)
* **storage:** fence owned photo attempts ([dee61b7](https://github.com/TolongLabs/AIRA/commit/dee61b79216c0206e5037ae4c6643bb682d832f5))
* **studio:** add agent pack commands ([75ea1a2](https://github.com/TolongLabs/AIRA/commit/75ea1a2d1469ea357dca53fce2e574ed8a99552a))
* **tools:** rank and validate photo candidates ([17beab6](https://github.com/TolongLabs/AIRA/commit/17beab64f263c8432ed565acc0eef4232ddd44d4))
* **turn:** ground member photo requests ([f69067d](https://github.com/TolongLabs/AIRA/commit/f69067dc199e2c6926e0fbd274710b2ca3ad388b))


### Bug Fixes

* **autofetch:** apply ADR-0212 ([7b12f60](https://github.com/TolongLabs/AIRA/commit/7b12f609bbec5f2784dd78a260b6ea097c3e3787))
* **ci:** retain stopped photo smoke fixture ([df58007](https://github.com/TolongLabs/AIRA/commit/df580070721578c6189e36edbb9ed54008308488))
* **gateway:** keep hook patch anchors reversible ([d18944b](https://github.com/TolongLabs/AIRA/commit/d18944b5f0c6580915e3396b23bc0e9caef18ea4))
* **media:** autofetch mentioned group links ([ee0a829](https://github.com/TolongLabs/AIRA/commit/ee0a829948f9aba3a7e3603f3f6f721b1f8c08eb))
* **photo:** accept subject pages in exa results ([9f70748](https://github.com/TolongLabs/AIRA/commit/9f70748bae3e00c34870ca956b003ba74f956ee2))
* **photo:** admit linked-device mention requests ([70607a6](https://github.com/TolongLabs/AIRA/commit/70607a636133711b914b9c1713a01fd7e831d4dd))
* **photo:** anchor focus to authored exchanges ([82ed72a](https://github.com/TolongLabs/AIRA/commit/82ed72a15d448c406a5171d25f36a7c97138e2d7))
* **photo:** anchor verified conversation focus ([a014655](https://github.com/TolongLabs/AIRA/commit/a01465569407d0aee1d852c0d372c22af8ccfb05))
* **photo:** bind stock photos by item identity ([64e2271](https://github.com/TolongLabs/AIRA/commit/64e22719da4f49b466dde10c5dbe49dc3bc574c9))
* **photo:** close review gaps in the photo turn ([a969a29](https://github.com/TolongLabs/AIRA/commit/a969a294e68da50f93f472cb9c125c30b2647de0))
* **photo:** decouple delivery from persona ([5870e97](https://github.com/TolongLabs/AIRA/commit/5870e97e14e1387c4150f46c15b348f9b31d1337))
* **photo:** ground focus and public identity ([977d70e](https://github.com/TolongLabs/AIRA/commit/977d70e278d30429a701d84814c106de44660a8c))
* **photo:** ground semantic visual requests ([0d3e25b](https://github.com/TolongLabs/AIRA/commit/0d3e25b8d8cd41433a62c4b1fc8463267ca22022))
* **photo:** match conversational articles ([193bb81](https://github.com/TolongLabs/AIRA/commit/193bb8169e6563a574c1f5ee16aef400d52ea4b4))
* **photo:** match model subjects by content words ([e9583f5](https://github.com/TolongLabs/AIRA/commit/e9583f585032bd917d0c5aa802ab76337ba2ffef))
* **photo:** match subjects named in two scripts ([882748d](https://github.com/TolongLabs/AIRA/commit/882748db283e99fa43a62461ea7f8626dc052d73))
* **photo:** prefer a new file for a repeat subject ([2f3eeb4](https://github.com/TolongLabs/AIRA/commit/2f3eeb45a2c7f78b73fdfe3507921691842661e4))
* **photo:** preserve mixed turns on fallback ([5f451c2](https://github.com/TolongLabs/AIRA/commit/5f451c23593ccf7a09c07c8fce9cdf67ec400526))
* **photo:** preserve persona stickers ([85b3285](https://github.com/TolongLabs/AIRA/commit/85b3285d064c48c23d8821152504f22809b5a7e1))
* **photo:** report a deadline abort as exhausted ([13908e6](https://github.com/TolongLabs/AIRA/commit/13908e69fb56c613fdcca876851c63168812d0d0))
* **photo:** resolve operative photo references ([04fa04c](https://github.com/TolongLabs/AIRA/commit/04fa04cddd1e83f2ce20beb3ee7f0c6fe8b46196)), closes [#361](https://github.com/TolongLabs/AIRA/issues/361)
* **photo:** skip blocked hosts and widen titles ([4a591bd](https://github.com/TolongLabs/AIRA/commit/4a591bd20328876ca412d56049feaa06d1f79a31))
* **photo:** sniff generic binary image types ([20a37f6](https://github.com/TolongLabs/AIRA/commit/20a37f629c70216f3f1c8034bdb215f6d95e3eb1))
* **photo:** strip the history note from replies ([3700167](https://github.com/TolongLabs/AIRA/commit/3700167c3ee554250872157bc39ce801ce2e31f6))
* **photo:** use dedicated image discovery ([d0c8103](https://github.com/TolongLabs/AIRA/commit/d0c810398ae511d9be014a7e003565fc7b9e0dae))
* preserve facts and fence photo retries ([86dcd8c](https://github.com/TolongLabs/AIRA/commit/86dcd8c1a3e81e9d18e9c2744278034e07916ef9))
* **site:** harden texture customization ([1593d01](https://github.com/TolongLabs/AIRA/commit/1593d012e4a9619a16b89e0a369ddc906ca14944)), closes [#453](https://github.com/TolongLabs/AIRA/issues/453)
* **site:** preserve texture through frosted shells ([6143c0f](https://github.com/TolongLabs/AIRA/commit/6143c0fc051053a69546e23fc21b1b4807c92cab))
* **site:** refine dashboard shell ([7785e6e](https://github.com/TolongLabs/AIRA/commit/7785e6e5ca435524b97767352f24d97e7a5ac1cf))
* **site:** refresh themed charts and focus cues ([6ecd3e9](https://github.com/TolongLabs/AIRA/commit/6ecd3e91ce6a2aca53d082c1d6b9d188ab344d20)), closes [#456](https://github.com/TolongLabs/AIRA/issues/456)
* **storage:** report the newest local snapshot ([2133777](https://github.com/TolongLabs/AIRA/commit/21337778874a27d55a5f918cb236fb52288ba5dd))
* **studio:** address pack workflow review ([831ca00](https://github.com/TolongLabs/AIRA/commit/831ca0075d939c015f697ceb230e25d1b9b95e23))
* **studio:** close pack preview qa gaps ([90fd224](https://github.com/TolongLabs/AIRA/commit/90fd224fdfc36c6a72f22c6cdb62bd9e5f2e895d))
* **studio:** protect private persona prose ([78db927](https://github.com/TolongLabs/AIRA/commit/78db927a88b482383469f02c0d913854116bd10d))
* **turn:** recognize photo chat shorthand ([974d33c](https://github.com/TolongLabs/AIRA/commit/974d33c387e9ff5843751bd15b00818f71d4cce5))

## [1.8.0](https://github.com/TolongLabs/AIRA/compare/v1.7.1...v1.8.0) (2026-11-26)


### Features

* **gateway:** add route-owned reminders ([9c81dc3](https://github.com/TolongLabs/AIRA/commit/9c81dc3a34ee9cd30b580da1bc64da937c7f9c0c)), refs [#402](https://github.com/TolongLabs/AIRA/issues/402)
* **gateway:** admit bounded direct media ([dfccf47](https://github.com/TolongLabs/AIRA/commit/dfccf47456c0682ff055dec41c2acf84b03d5674)), refs [#402](https://github.com/TolongLabs/AIRA/issues/402)
* **models:** add optional media role ([325fd3d](https://github.com/TolongLabs/AIRA/commit/325fd3d41a434b05182474bc85dbc31bab45372d)), refs [#402](https://github.com/TolongLabs/AIRA/issues/402)

## [1.7.1](https://github.com/TolongLabs/AIRA/compare/v1.7.0...v1.7.1) (2026-11-26)


### Bug Fixes

* **cli:** avoid waiting on browser pipes ([0c00d62](https://github.com/TolongLabs/AIRA/commit/0c00d6207e2e3db8542c33456443b1c579c195d1))

## [1.7.0](https://github.com/TolongLabs/AIRA/compare/v1.6.1...v1.7.0) (2026-11-26)


### Features

* **cli:** verify native Linux image platform ([8b6fa58](https://github.com/TolongLabs/AIRA/commit/8b6fa5893558f4e7c86abec5255c115097a192d3))
* **gateway:** accept exact Hermes versions ([e5af09f](https://github.com/TolongLabs/AIRA/commit/e5af09fae0ff4f54492bda9082ab9cba82b7481a))
* **gateway:** add typed text delivery ([1636252](https://github.com/TolongLabs/AIRA/commit/16362528981bedbe605177dd796da99d644ce3b7))
* **gateway:** deliver portable report documents ([8d94b09](https://github.com/TolongLabs/AIRA/commit/8d94b09302de4843c04290e1a6e91a00961560cb))
* **gateway:** persist one-time delivery claims ([b325321](https://github.com/TolongLabs/AIRA/commit/b32532174ddbebc7b6094b5a91c892c3d966d3fe))
* **hermes:** attach typed transport safely ([609bf95](https://github.com/TolongLabs/AIRA/commit/609bf959f1d160bc87fe1da5eb08bf5fec2de1dd))


### Bug Fixes

* **cli:** pin native Compose creation platform ([11fe9f6](https://github.com/TolongLabs/AIRA/commit/11fe9f6fbf67a00f5223dd0802ff054c0d258a4c))
* **deploy:** preserve native release identity ([89f3cc0](https://github.com/TolongLabs/AIRA/commit/89f3cc019b5c403e68bfbd2e99aadba1889bfe63))
* **gateway:** bind exact receipts and isolate acks ([de1cae0](https://github.com/TolongLabs/AIRA/commit/de1cae0e620ea5709312de0483395cf9762e892a))
* **gateway:** require complete version history ([2bfec29](https://github.com/TolongLabs/AIRA/commit/2bfec298c407d3bac74a97d02e392e97842ffcfa))
* **hermes:** guard route transition races ([2fb7bed](https://github.com/TolongLabs/AIRA/commit/2fb7bed98bc33e9e6aba5263e6736154b3f028cf))
* **hermes:** refuse running typed transitions ([eb2b553](https://github.com/TolongLabs/AIRA/commit/eb2b5532aa999b0d427576ce161781f6166e3b0e))

## [1.6.1](https://github.com/TolongLabs/AIRA/compare/v1.6.0...v1.6.1) (2026-11-25)


### Bug Fixes

* **cli:** report uncertain activation readback truthfully ([45a3951](https://github.com/TolongLabs/AIRA/commit/45a3951617b01e78b64f8bee6e9f1d24ea2e9b75))
* **media:** classify watcher failures ([29cf8d0](https://github.com/TolongLabs/AIRA/commit/29cf8d0304bb77a2142923da010f9ff16f016237))
* **media:** close watch review edge cases ([a2d019f](https://github.com/TolongLabs/AIRA/commit/a2d019f2ba2b38311c54d8294325e401c4d9fe88))
* **media:** preserve youtube range evidence ([7116c15](https://github.com/TolongLabs/AIRA/commit/7116c15d6649456f045b3435c1aa298d8027ba5c))
* **media:** recover youtube watch gaps ([c9c25a2](https://github.com/TolongLabs/AIRA/commit/c9c25a225a88f67cc2e7f32db1b9d6bbdaf96fac))
* **media:** resolve specialist watch findings ([3453d83](https://github.com/TolongLabs/AIRA/commit/3453d836afd401cb411af2c75f1e1fbb7308b2a4))

## [1.6.0](https://github.com/TolongLabs/AIRA/compare/v1.5.0...v1.6.0) (2026-11-25)


### Features

* **auth:** isolate standalone owner authority ([3670095](https://github.com/TolongLabs/AIRA/commit/3670095559c52317e959c1932110639e05e90ee5))
* **cli:** attach update and restore safely ([e66ede3](https://github.com/TolongLabs/AIRA/commit/e66ede336a225c52a4e6565ec0527907f14edce7))
* **cli:** config and diagnostic commands ([d7738ea](https://github.com/TolongLabs/AIRA/commit/d7738ea6f36fb59814dd48247b0da770eead58da))
* **cli:** install and discover standalone AIRA ([c802e4c](https://github.com/TolongLabs/AIRA/commit/c802e4cbac42f7733e118e2e19d06c7c018cd1c0))
* **config:** persist standalone model revisions ([8dd0476](https://github.com/TolongLabs/AIRA/commit/8dd0476390b08f27235207f65be154c63379945b))
* **core:** activate standalone model revisions ([9eb5b60](https://github.com/TolongLabs/AIRA/commit/9eb5b6059724796ee13f6b4fe87bf9b260ab0938))
* **core:** boot standalone without model keys ([37ab555](https://github.com/TolongLabs/AIRA/commit/37ab555f6c0eefd2e4aabc9f23789ab824e04b81))
* **format:** let a pack switch off bubble capitals ([4583d9c](https://github.com/TolongLabs/AIRA/commit/4583d9c05e7c7868e828fa618350d158b0b83259))
* **gateway:** add pinned Hermes text adapter ([5cbc7a8](https://github.com/TolongLabs/AIRA/commit/5cbc7a8f415f65af3da19410994bca3d471b2894))
* **gateway:** admit trusted standalone turns ([bcc58f2](https://github.com/TolongLabs/AIRA/commit/bcc58f2ad8f579df4394e2ce615f6422308dedda))
* **site:** guide standalone setup ([9b01029](https://github.com/TolongLabs/AIRA/commit/9b01029742ed5d11e06fba44970fde57138e8d97))


### Bug Fixes

* **bench:** match turn by message identity ([d305479](https://github.com/TolongLabs/AIRA/commit/d305479d977374ab8b5a094e75c251dc3c2f44d2))
* **cli:** allow bounded restart verification ([b9634a0](https://github.com/TolongLabs/AIRA/commit/b9634a02f7a2c1a558a92e261124645221a08e93))
* **gateway:** bind standalone route identity ([b47e8f6](https://github.com/TolongLabs/AIRA/commit/b47e8f617b9e0530a4339e4a9dd74723e8294fab))
* **site:** hide the example persona in chat settings ([cb76567](https://github.com/TolongLabs/AIRA/commit/cb76567ffc173d7ddc8da69effbb5169925f7500))

## [1.5.0](https://github.com/TolongLabs/AIRA/compare/v1.4.1...v1.5.0) (2026-11-24)


### Features

* **api:** add dashboard activity and portraits ([055a5bb](https://github.com/TolongLabs/AIRA/commit/055a5bbee0bd37d6d3c1c779f177016e9ebf6efa))
* **api:** reconcile owner text submissions ([2ce41e8](https://github.com/TolongLabs/AIRA/commit/2ce41e8e4d6ab19a43ad02441eef1a4fe28ed01d))
* **site:** connect dashboard preview workflows ([2374c88](https://github.com/TolongLabs/AIRA/commit/2374c8855fdcc40d4a29c8326cdba0a2575b45ce))
* **site:** edit host settings and reply routes ([0ac4a83](https://github.com/TolongLabs/AIRA/commit/0ac4a83c6208ed476f45031d4a1d2d3532f27b3b))
* **site:** protect preview data operations ([507b9f3](https://github.com/TolongLabs/AIRA/commit/507b9f3ffb3a067d6126fd77d98f0cda4f294e99))
* **site:** reconcile state across dashboard views ([cc92619](https://github.com/TolongLabs/AIRA/commit/cc926191206f3e688986e87044b3acebeb0547e9))
* **site:** refine dashboard workspaces ([d94dbf8](https://github.com/TolongLabs/AIRA/commit/d94dbf8bb3905d0adae5fe254d5fd359c2c5a3eb))
* **site:** show running configuration revision ([7be604d](https://github.com/TolongLabs/AIRA/commit/7be604d1449f6546a1f3b0fa33fa755edd8d7f62))
* **site:** stage dashboard routes under preview ([b7d2df2](https://github.com/TolongLabs/AIRA/commit/b7d2df22f7830d77538a4a80447dba4714f1106e))
* **studio:** stage pack operations ([cc6ea18](https://github.com/TolongLabs/AIRA/commit/cc6ea186179fd02940695ff028ba9043ffd11253))


### Bug Fixes

* **deploy:** pin and verify dashboard switches ([7a4f080](https://github.com/TolongLabs/AIRA/commit/7a4f08099c72bcbcc6ea883d0c8462eeb35c3c06))
* **deploy:** verify the active dashboard entry ([83add80](https://github.com/TolongLabs/AIRA/commit/83add801fa4a91644048c92c035467724d60010c))
* **persona:** keep direct identity replies in role ([e90dbbb](https://github.com/TolongLabs/AIRA/commit/e90dbbb9a70be217aac6defa700629cf64c50fdb))
* **site:** align dashboard with figma layouts ([269b002](https://github.com/TolongLabs/AIRA/commit/269b002d8b04d98875e325406398cf9027e52e4d))
* **site:** feather the cursor glow trail ([0c07e10](https://github.com/TolongLabs/AIRA/commit/0c07e10933ccddb46dcc730e228b1f7fc1849aea))
* **site:** finish missing routine checks ([38c06f0](https://github.com/TolongLabs/AIRA/commit/38c06f061bc7e0f0c99ca3f05c67adaf6752c8a1))
* **site:** keep scoped settings in sync ([ff099b6](https://github.com/TolongLabs/AIRA/commit/ff099b6312ff3e36a5ab821266c86001c2bfb99d))
* **site:** make the graph keyboard accessible ([b5c3b78](https://github.com/TolongLabs/AIRA/commit/b5c3b786be522938d59295ff92eb49d1d6b00685))
* **site:** match the service health card surface ([68a9850](https://github.com/TolongLabs/AIRA/commit/68a98504a7a99b360cb4155a82c8601519b41394))
* **site:** polish dashboard surfaces and charts ([dd9b889](https://github.com/TolongLabs/AIRA/commit/dd9b8890f5574564e02e4522154c0830ed71c8b8))
* **site:** preserve legacy dashboard bookmarks ([d2781be](https://github.com/TolongLabs/AIRA/commit/d2781be95e47969f790d7460896e166a7bd69b8f))
* **site:** reconcile host settings before save ([f614691](https://github.com/TolongLabs/AIRA/commit/f61469179974810197b069eabf30f792dbf71aae))
* **site:** recover when a dashboard view fails ([6e8213a](https://github.com/TolongLabs/AIRA/commit/6e8213af2452ae630af60d62b29d99cd8e88a5cf))
* **site:** redact caught workspace errors ([1d74cf1](https://github.com/TolongLabs/AIRA/commit/1d74cf1069c6eec9c3b75dd310589cfe2cef1492))
* **site:** refine owner dashboard workflows ([f0ca0bc](https://github.com/TolongLabs/AIRA/commit/f0ca0bcc17d96761c26499db236c82bd55d06c09))
* **site:** reflow notice controls within cards ([216a9dd](https://github.com/TolongLabs/AIRA/commit/216a9dd0c3d12a28c81729fbe2b3d9a3eaffff66))
* **site:** restore focus across dashboard tasks ([911002a](https://github.com/TolongLabs/AIRA/commit/911002a9ad39acbb053b0baa3e35888bb18bc622))
* **site:** restore pack edits and core settings ([5aa792e](https://github.com/TolongLabs/AIRA/commit/5aa792e37fb14a6b1da6100f15f033dbc8700a96))
* **site:** wrap classic headings at phone widths ([f6e180c](https://github.com/TolongLabs/AIRA/commit/f6e180ca27aca17f6ae91c7235d770194e47b5d2))
* **social:** verify videos attached to Facebook group posts ([d82a897](https://github.com/TolongLabs/AIRA/commit/d82a8977d8a13a8a9736019c68e99e13b8b6384c))
* **studio:** coordinate footer updates ([8b8b8e6](https://github.com/TolongLabs/AIRA/commit/8b8b8e6bc38d2b338254ca15afad5caf56b431d8))
* **studio:** merge drafts by changed field ([7ab085b](https://github.com/TolongLabs/AIRA/commit/7ab085b790ce4f73881488cee072e5ca10d1c22f))
* **studio:** preserve linked pack values ([46298df](https://github.com/TolongLabs/AIRA/commit/46298df6e797761ba433ddea676ebcbc84f1775b))
* **studio:** read files from legacy packs ([2a481d3](https://github.com/TolongLabs/AIRA/commit/2a481d3919343383dd29ed14df012dd5cfd8a8ae))

## [1.4.1](https://github.com/TolongLabs/AIRA/compare/v1.4.0...v1.4.1) (2026-11-23)


### Bug Fixes

* **deploy:** package the updater's offline snapshot helper ([1e430f0](https://github.com/TolongLabs/AIRA/commit/1e430f0ed6f03e7e63e576a4af1b671cd88a2066))
* **settings:** preserve active bindings when clearing inherited defaults ([f3ddbd5](https://github.com/TolongLabs/AIRA/commit/f3ddbd55b9f66c0284308a60ca3ec28521637590))
* **site:** repair owner console and deploy checks ([bf743d7](https://github.com/TolongLabs/AIRA/commit/bf743d76ec5af99abc708eb1e1b1209c02678fd2))
* **site:** resolve owner console review findings ([9573bf6](https://github.com/TolongLabs/AIRA/commit/9573bf6efc15dcc1ec14f27e7fadd3ae94d91122))
* **site:** verify owner save receipts and guard unloaded files ([4269b28](https://github.com/TolongLabs/AIRA/commit/4269b281a114d44fc899240207b6dab2900aff81))

## [1.4.0](https://github.com/TolongLabs/AIRA/compare/v1.3.0...v1.4.0) (2026-11-22)


### Features

* **devops:** refresh the Graphify graph on main ([4ab7c61](https://github.com/TolongLabs/AIRA/commit/4ab7c6114b2ce84f35f3bbce326ab55b1af38194))
* **gateway:** offer media in direct chats ([34e747f](https://github.com/TolongLabs/AIRA/commit/34e747f601f4de4d362a4e21c43a9a09f1206f94))
* **media:** compress oversized linked videos ([7dce967](https://github.com/TolongLabs/AIRA/commit/7dce967de10118be250453f743e3b59cbe697006))
* **media:** enforce video duration before send ([f37ee82](https://github.com/TolongLabs/AIRA/commit/f37ee8238042470d4cbb797559d8534fe8f6bc3e))
* **media:** expire delivered files ([ed025a8](https://github.com/TolongLabs/AIRA/commit/ed025a895aedc108657ec2546ff204fb562ac4a6))
* **site:** add per-platform chat switches ([c8cebfd](https://github.com/TolongLabs/AIRA/commit/c8cebfd3efcb74b5dca812bb2500879aef75b395))
* **site:** allow post media in direct chats ([5bcc55e](https://github.com/TolongLabs/AIRA/commit/5bcc55efbbf78bc4b33c9f4aaa16d9da8ed612c9))
* **social:** add Douyin and TikTok Apify mirrors ([b30418b](https://github.com/TolongLabs/AIRA/commit/b30418b52dca2bfda7fc0479cc9a97d263abf185))
* **social:** add LinkedIn Apify mirror reader ([46cc02f](https://github.com/TolongLabs/AIRA/commit/46cc02ffd656d90a323750b8b5bc6f260e7e7f2f))
* **social:** add opt-in mirror readers ([2ee42b8](https://github.com/TolongLabs/AIRA/commit/2ee42b8d308b9323108753bf4cd8981cc77c31fd))
* **social:** add Rednote Apify mirror reader ([8b55f57](https://github.com/TolongLabs/AIRA/commit/8b55f57ae44249811f95358e734f549e7d224e25))
* **social:** correlate all lookup consumers with system records ([cc01773](https://github.com/TolongLabs/AIRA/commit/cc01773a55fbf5c1493057962373527ecad36d95))
* **social:** enforce chat platform switches ([e92206e](https://github.com/TolongLabs/AIRA/commit/e92206e33621db52480a1e23d3da2138e2a2fb4c))
* **social:** read and fetch Lemon8 posts ([3253bbe](https://github.com/TolongLabs/AIRA/commit/3253bbe83d1ee3447d4786b63ae1584152d4f446))
* **social:** recognise Douyin video links ([f9f91b5](https://github.com/TolongLabs/AIRA/commit/f9f91b5a160994e0d823f86814576249ec4eb7d4))
* **social:** recognise LinkedIn post links ([87d71b2](https://github.com/TolongLabs/AIRA/commit/87d71b2de8dc0af69e2026d170c8231a8cedf9ec))
* **social:** recognise Rednote note links ([df98066](https://github.com/TolongLabs/AIRA/commit/df9806624c44410cc6c75cdc726cbc5ecead7ba1))
* **social:** unify DM fetch and video support ([020bc1d](https://github.com/TolongLabs/AIRA/commit/020bc1dbd675065c24744225d8c54f03795e248b))
* **social:** verify native video ownership ([e1780f4](https://github.com/TolongLabs/AIRA/commit/e1780f4553ba92e66c18005ada0e71516d73ad4e))


### Bug Fixes

* **api:** enforce binding policy on writes ([fffb7f3](https://github.com/TolongLabs/AIRA/commit/fffb7f351233b615ffe87b37f23a07524b664811))
* **footer:** show both linked-video labels ([5083b8d](https://github.com/TolongLabs/AIRA/commit/5083b8d6e64dd78c405ce657610ba110a5ef0540))
* **footer:** show up to three tool labels ([2d8a307](https://github.com/TolongLabs/AIRA/commit/2d8a3078934aef0575783e772b1875bff22294a5))
* **media:** avoid requesting an attachment resend ([7f01731](https://github.com/TolongLabs/AIRA/commit/7f017316beaec5b4da9c8bdc7042519fa820fdb0))
* **media:** bound gateway file loading ([804e957](https://github.com/TolongLabs/AIRA/commit/804e95738cbfced64a27d0f531f56a5868d67704))
* **media:** bound mirror video transfers ([65d356c](https://github.com/TolongLabs/AIRA/commit/65d356c0f75a4a2c0dff0a0a41d579ee6679f130))
* **media:** close gaps found in the [#299](https://github.com/TolongLabs/AIRA/issues/299) review ([4c0263c](https://github.com/TolongLabs/AIRA/commit/4c0263cc1b973795c0857e3a64650d946dd507d7))
* **media:** close gaps found in the [#303](https://github.com/TolongLabs/AIRA/issues/303) review ([aa2067f](https://github.com/TolongLabs/AIRA/commit/aa2067f18f28d5cd6c8eca2dc1fd0bf24f907841))
* **media:** enforce verified delivery scope ([7b2fba1](https://github.com/TolongLabs/AIRA/commit/7b2fba1eaf1ebe742785a6f02edf24ba49550545))
* **media:** label thumbnail fallback and log download failures ([d9b7d00](https://github.com/TolongLabs/AIRA/commit/d9b7d00b3dc73abeb4d152897512ac39a3ee5829))
* **media:** let TikTok ranges wait for headers ([03f7231](https://github.com/TolongLabs/AIRA/commit/03f723175ff74af96eca5d29bfa97cc947fb0834))
* **media:** raise asset timeout and rate limit ([66c0036](https://github.com/TolongLabs/AIRA/commit/66c00367dfe84f45e6bfacb3636a8990384c9c3c))
* **media:** recover transient reads and replies ([49eddf2](https://github.com/TolongLabs/AIRA/commit/49eddf2da2ef777725e85fdbd827a70cdbfdd264))
* **media:** resume stalled TikTok byte ranges ([a607d85](https://github.com/TolongLabs/AIRA/commit/a607d858acb6de02db3a990083e4e8eedfb49f9b))
* **media:** share one social download policy ([b7c36cb](https://github.com/TolongLabs/AIRA/commit/b7c36cb8bfccd34de4e923beab50348bb7b1c744))
* **media:** stop refused ranges and verify resumes ([7f0601d](https://github.com/TolongLabs/AIRA/commit/7f0601db6246f7bb072e8b0ca6b4da5d109e670c))
* **media:** support bounded five-minute clips ([26aabc0](https://github.com/TolongLabs/AIRA/commit/26aabc0f456fcff4f89ef2a25a47aae50142e532))
* **media:** tighten mirror routes and resumes ([917bafe](https://github.com/TolongLabs/AIRA/commit/917bafe468716e9afadda9efb2a1ea77f1be54da))
* **records:** keep lookup reasons and bound inputs ([1bfaa0c](https://github.com/TolongLabs/AIRA/commit/1bfaa0cf46b0e06044b6649b19093ec8b4fea954))
* **records:** keep refusal codes in failures ([1b3f785](https://github.com/TolongLabs/AIRA/commit/1b3f7859cd79c2fb0a60bf2f36b52467f6f22375))
* recover replies and fetch verified Shorts ([92ce487](https://github.com/TolongLabs/AIRA/commit/92ce4875f554ecb11a1cd7c03c9264faeb701acd))
* **site:** address Opus review findings ([212e34e](https://github.com/TolongLabs/AIRA/commit/212e34e3c17e72b429e73a3f28b392a6232d8264))
* **site:** explain YouTube intake permission ([4ee47ae](https://github.com/TolongLabs/AIRA/commit/4ee47ae8bc4455a50d962c183507e53e55f48b68))
* **site:** preserve chat and schedule settings ([ff232a7](https://github.com/TolongLabs/AIRA/commit/ff232a729c11b3dccc96885e0d90f1932539b521))
* **site:** show chat names and drop site token ([b2ce100](https://github.com/TolongLabs/AIRA/commit/b2ce100068c59de2d36f874f31fc6314d5dbe274))
* **social:** allow context-free search probes ([61370e8](https://github.com/TolongLabs/AIRA/commit/61370e8f7b3dcd0956067a0e58e85139a6cccd81))
* **social:** enforce LinkedIn recognition on reads ([723c01c](https://github.com/TolongLabs/AIRA/commit/723c01c11207449e717e8ce6585d21f3ca684ce0))
* **social:** enforce switches across page reads ([fadd0a8](https://github.com/TolongLabs/AIRA/commit/fadd0a89b5f14cb67123ca282c37a4152e2f5d61))
* **social:** fetch original Reddit photos ([7fad95b](https://github.com/TolongLabs/AIRA/commit/7fad95b9d15487ed0f3e2ef00d446e9be9a1db2d))
* **social:** give TikWM time to answer ([3b46aed](https://github.com/TolongLabs/AIRA/commit/3b46aedd7f913cdd0b18d2947e44cc5625eafd40))
* **social:** normalize links across media intake ([265dfa4](https://github.com/TolongLabs/AIRA/commit/265dfa44c99b36d155ded1f301a907eda6511ca5))
* **social:** recognise LinkedIn ugcPost links ([470e6c4](https://github.com/TolongLabs/AIRA/commit/470e6c4dc698eadd10399fd304764a7a0e05f177))
* **social:** reserve Rednote subdomains ([61a474e](https://github.com/TolongLabs/AIRA/commit/61a474e492d2353475830e51857f5af70f573183))
* **social:** resolve LinkedIn and XHS shares ([2d85a1f](https://github.com/TolongLabs/AIRA/commit/2d85a1fb7a2459679c7753a767f8631d5592cdfb))
* **social:** reuse watched post evidence ([af8f11b](https://github.com/TolongLabs/AIRA/commit/af8f11be1f018f54d335375b41afdc5121ff35ea))
* **social:** scope Reddit group attachments ([9b3a494](https://github.com/TolongLabs/AIRA/commit/9b3a494ba124b57a9c5a369ceb49171e66521a5e))
* **social:** share reads and resolve Douyin links ([61be4b4](https://github.com/TolongLabs/AIRA/commit/61be4b4834b7ae4831c1d9d6191b166bcd6d57c7))
* **social:** verify Lemon8 reads and media ([a580040](https://github.com/TolongLabs/AIRA/commit/a58004086254fce2c5dc2d973d22f936c8238424))
* **tools:** check weak ETags with dates ([310ec01](https://github.com/TolongLabs/AIRA/commit/310ec0165cea0b9a6f21a4bd92fad5252425c263))
* **tools:** detect challenge pages by title ([18e4382](https://github.com/TolongLabs/AIRA/commit/18e4382b5d0bfe301d3f5b5d5cd4d55ce6241824))
* **tools:** drop brand rules from list search ([04dc764](https://github.com/TolongLabs/AIRA/commit/04dc7647589176a462b5abede1c32ff4d8724037))
* **tools:** fail typed search on provider errors ([49f8d7a](https://github.com/TolongLabs/AIRA/commit/49f8d7a6b2d17f8a80027540165183aa522a2a0b))
* **tools:** harden plain page reads ([0c2cdb3](https://github.com/TolongLabs/AIRA/commit/0c2cdb325e8ce1c26612196dd972d101d6bf2df0))
* **tools:** keep list lines whole when splitting ([35c96a3](https://github.com/TolongLabs/AIRA/commit/35c96a32ebf5c9c382f32eaa5f38cde52c6df3f4))
* **tools:** keep size lines and raw ETag checks ([1effd6a](https://github.com/TolongLabs/AIRA/commit/1effd6a854384a3aa49e0418b2a004f1ade611be))
* **tools:** narrow captcha checks and aborts ([cd35b2c](https://github.com/TolongLabs/AIRA/commit/cd35b2c0798030329dd294eb95f361731414c669))
* **tools:** split sentences around abbreviations ([91e6454](https://github.com/TolongLabs/AIRA/commit/91e64548e9d3fb04671debe211787a719b512025))

## [1.3.0](https://github.com/TolongLabs/AIRA/compare/v1.2.0...v1.3.0) (2026-11-21)


### Features

* **feedback:** implement private report form flow ([2cc8449](https://github.com/TolongLabs/AIRA/commit/2cc844940a05c44a54a8eb7a16d21b0109face0e)), closes [#125](https://github.com/TolongLabs/AIRA/issues/125)
* **footer:** cite the sources used in replies ([f69b3bd](https://github.com/TolongLabs/AIRA/commit/f69b3bd306ced257de689aa50694bdb231acbbc6))
* **format:** label successful image searches ([be502b9](https://github.com/TolongLabs/AIRA/commit/be502b9f24206f2635d4a224573b2d98f5afb0f7))
* **site:** list enabled social capabilities in chats ([595b854](https://github.com/TolongLabs/AIRA/commit/595b85459113bcb70b336b9edfcb35b187909204))
* **social:** recognise and resolve more post links ([c3bab69](https://github.com/TolongLabs/AIRA/commit/c3bab69cda129b383c2235c05918ae2572fc5b36))
* **social:** run an ordered reader chain ([f83f660](https://github.com/TolongLabs/AIRA/commit/f83f66049958c168c922b8a4f4123d7656e3859f))
* **social:** verify and track group autofetch attachments ([351ec31](https://github.com/TolongLabs/AIRA/commit/351ec311cf06d62d7303b16560b024e54cbd1795))
* **tools:** add reverse-image hints ([bc27afc](https://github.com/TolongLabs/AIRA/commit/bc27afc96bb5bfba810d45abdd816381036ee1a0))
* **tools:** deepen web search for structured facts ([2ce8843](https://github.com/TolongLabs/AIRA/commit/2ce8843167157778813d8540a8a92042d786dc84))


### Bug Fixes

* **feedback:** contain sync failures and preserve retention ([57bd7cc](https://github.com/TolongLabs/AIRA/commit/57bd7cc7f07298a1f871e16ba13dd2149e848802)), closes [#125](https://github.com/TolongLabs/AIRA/issues/125)
* **media:** keep the model in role about media ([f3dae78](https://github.com/TolongLabs/AIRA/commit/f3dae788af2a29eb20043901918d3ef6b3596721))
* **persona:** keep replies in character ([b11aeb5](https://github.com/TolongLabs/AIRA/commit/b11aeb54ec140aeb7ce0f251961964a091dc70c3))
* **prompt:** tie the newest message to its media ([aab72ab](https://github.com/TolongLabs/AIRA/commit/aab72abf95294b9bc29e271e6dc75d58613792c4))
* **records:** preserve the claimed window cursor during pruning ([b7ef984](https://github.com/TolongLabs/AIRA/commit/b7ef984882bde927c4738e7f8a09a2a253f8084c)), closes [#125](https://github.com/TolongLabs/AIRA/issues/125)
* **social:** bound the share resolver deadline ([7dc0909](https://github.com/TolongLabs/AIRA/commit/7dc09096a3e2b080e44d4c3ff767363637f9f617))
* **social:** preserve known fields when filling gaps ([8e6b9a0](https://github.com/TolongLabs/AIRA/commit/8e6b9a0f5590b46c2c11b23a2946bb84ab1e3269))
* **social:** read Facebook photos from the page ([61a5d11](https://github.com/TolongLabs/AIRA/commit/61a5d117ae5fda6d042fd132108f80c8223eb807))
* **social:** record reader attempts and reject empty partials ([195aa5a](https://github.com/TolongLabs/AIRA/commit/195aa5ae4f7f234ddea4162d5105b136a6c617f5))
* **tools:** handle redirects and blocked pages ([3e74c34](https://github.com/TolongLabs/AIRA/commit/3e74c34909c2678e1ab6037ca8099649612c362c))
* **tools:** index only validated turn images ([bc8269a](https://github.com/TolongLabs/AIRA/commit/bc8269a5343afbcf018eb8200d2320b03f402015))
* **tools:** preserve social failure outcomes ([1959a40](https://github.com/TolongLabs/AIRA/commit/1959a40678f1ed984025fa587ca5f64ac25d515b))
* **tools:** restrict reads to links seen this turn ([8fefbc1](https://github.com/TolongLabs/AIRA/commit/8fefbc109216bebc0868229843ddd3a9b7a62fdc))
* **tools:** retain intake links and padded source ids ([513463b](https://github.com/TolongLabs/AIRA/commit/513463bfabf6f49e470608c9ddeefafc97eeb220))

## [1.2.0](https://github.com/TolongLabs/AIRA/compare/v1.1.0...v1.2.0) (2026-11-18)


### Features

* **gateway:** send autofetch media from the core ([a0170bf](https://github.com/TolongLabs/AIRA/commit/a0170bfb2aae53ff64c820ca390885bbefffdc4c)), closes [#214](https://github.com/TolongLabs/AIRA/issues/214)
* **media:** answer group post links with media ([29abbe6](https://github.com/TolongLabs/AIRA/commit/29abbe6ef586789cf097cf2bf58a53ea0c8e7e65)), closes [#214](https://github.com/TolongLabs/AIRA/issues/214)
* **migration:** map the old autofetch permission ([8f25066](https://github.com/TolongLabs/AIRA/commit/8f25066224f5be53631179835a75616bd01bf71d)), closes [#214](https://github.com/TolongLabs/AIRA/issues/214)
* **site:** switch post media per group ([a749d32](https://github.com/TolongLabs/AIRA/commit/a749d323b9a1182836a3182250804716c997d963)), closes [#214](https://github.com/TolongLabs/AIRA/issues/214)


### Bug Fixes

* **deploy:** ignore the version in the deps layer ([ce4f2ac](https://github.com/TolongLabs/AIRA/commit/ce4f2ac552c0dda5755e3ad707985ed3b083676d)), closes [#226](https://github.com/TolongLabs/AIRA/issues/226)
* **deploy:** pull a few MB on a code-only deploy ([c6e7c49](https://github.com/TolongLabs/AIRA/commit/c6e7c49a8c771d5bda43a4580f26acf6737d9ec0)), closes [#224](https://github.com/TolongLabs/AIRA/issues/224)
* **social:** follow threads short and share links ([5ffab10](https://github.com/TolongLabs/AIRA/commit/5ffab108f1a3d6ea8bd8eddd8c2237154a17aaa9)), closes [#213](https://github.com/TolongLabs/AIRA/issues/213)
* **social:** read every photo in a shared post ([d6c6543](https://github.com/TolongLabs/AIRA/commit/d6c654369bdcbb6e6a473fd7aed58b592bd9fb31)), closes [#213](https://github.com/TolongLabs/AIRA/issues/213)
* **social:** read facebook photo posts from pages ([2592b28](https://github.com/TolongLabs/AIRA/commit/2592b280309b92094ff058bf959f6f8420e87350))
* **social:** read facebook video links ([bac2e27](https://github.com/TolongLabs/AIRA/commit/bac2e27a7f68c8d2f0350bbd22156ac1ea0365e1)), closes [#217](https://github.com/TolongLabs/AIRA/issues/217)
* **social:** read instagram posts from their page ([fa6c1f0](https://github.com/TolongLabs/AIRA/commit/fa6c1f06ccd45be2514fbb71882816e0b0845d68)), closes [#217](https://github.com/TolongLabs/AIRA/issues/217)

## [1.1.0](https://github.com/TolongLabs/AIRA/compare/v1.0.0...v1.1.0) (2026-11-17)


### Features

* **footer:** name watched media, site labels ([a8118ff](https://github.com/TolongLabs/AIRA/commit/a8118ffb958d0c41568caa684872ed8ffda88641)), closes [#166](https://github.com/TolongLabs/AIRA/issues/166)
* **lessons:** import the old library ([2a48823](https://github.com/TolongLabs/AIRA/commit/2a48823c16d63cb1a65e7f77f2ef1040934c3aa9))
* **memory:** per-chat memory switch ([3072c66](https://github.com/TolongLabs/AIRA/commit/3072c66a7931e384b0143bd1e1e3a847e5800cd4))
* **models:** deeper thinking on request ([c832013](https://github.com/TolongLabs/AIRA/commit/c8320133bf3ce2ca708d807d0023a326abcfda47)), closes [#90](https://github.com/TolongLabs/AIRA/issues/90)
* **records:** store reply latency and failures ([29efbc3](https://github.com/TolongLabs/AIRA/commit/29efbc3b39065f3f9f326317c2562bc057c5af64))
* **render:** render PDF reports with Typst ([079fe03](https://github.com/TolongLabs/AIRA/commit/079fe035c0eca874f795b32c3e74be0a2c6a3b4f))
* **research:** research jobs and the PDF offer ([28beaf7](https://github.com/TolongLabs/AIRA/commit/28beaf7d75acd3dac421a8ed2ad7b1abdc306e07))
* **settings:** per-chat context and memory page ([6e15cb0](https://github.com/TolongLabs/AIRA/commit/6e15cb0d73cca9115a5c6d22e0ebbc04e45695d9))
* **site:** show how each feature's tools run ([f4f21fd](https://github.com/TolongLabs/AIRA/commit/f4f21fd1844e9be9990e64dd505b0f95c17835fa))
* **storage:** ship snapshots with restic ([74fd289](https://github.com/TolongLabs/AIRA/commit/74fd2890f31c1b22f427a9cb1619ce146182c384)), closes [#36](https://github.com/TolongLabs/AIRA/issues/36)
* **tools:** /doc writes Markdown or PDF ([7daff01](https://github.com/TolongLabs/AIRA/commit/7daff01ef9eaf43deacb5f6f22a6338ec05b7118)), closes [#158](https://github.com/TolongLabs/AIRA/issues/158)


### Bug Fixes

* **deploy:** bound every host deploy step ([18dfa23](https://github.com/TolongLabs/AIRA/commit/18dfa2348f1eb54ca34ce4b2210dd31d7a276f7f)), closes [#179](https://github.com/TolongLabs/AIRA/issues/179)
* **deploy:** retry a stalled image pull ([c525240](https://github.com/TolongLabs/AIRA/commit/c5252406ed3a33de4c1bff666fd21d554b5fbae1)), closes [#187](https://github.com/TolongLabs/AIRA/issues/187)
* **diagrams:** define fill colours so ERD headers render ([186bf5e](https://github.com/TolongLabs/AIRA/commit/186bf5ee49b37fb37dd455d9fb757fd635585db7))
* **diagrams:** give every diagram an opaque background ([08f5ee0](https://github.com/TolongLabs/AIRA/commit/08f5ee0666e5d5a4270584eea1cb742bed3be26c))
* **gateway:** read quoted and inline media ([1798ff9](https://github.com/TolongLabs/AIRA/commit/1798ff9eef39bb0c646deaed72091a027ab0f57f)), closes [#151](https://github.com/TolongLabs/AIRA/issues/151)
* **lessons:** read wiki links in old song lines ([9dc4c47](https://github.com/TolongLabs/AIRA/commit/9dc4c47b08655ccd3cfc09d080ef30b2172815cf)), closes [#38](https://github.com/TolongLabs/AIRA/issues/38)
* **media:** watch YouTube links in segments ([e80d4d8](https://github.com/TolongLabs/AIRA/commit/e80d4d834379c6993e3badf5dca2e4167be4fb4d)), closes [#163](https://github.com/TolongLabs/AIRA/issues/163)
* **memory:** record judge and job failures ([163a320](https://github.com/TolongLabs/AIRA/commit/163a320e5dfeaf636ffe3e4e4c389470d9567d35))
* **memory:** skip queued jobs once memory is off ([1250f3c](https://github.com/TolongLabs/AIRA/commit/1250f3c5770e007ba34879317f9e2a1c10be67bb)), closes [#160](https://github.com/TolongLabs/AIRA/issues/160)
* **models:** count cached input on subscription ([de11f18](https://github.com/TolongLabs/AIRA/commit/de11f18ae445e2bead73bd67f14bd3af24d330da)), closes [#172](https://github.com/TolongLabs/AIRA/issues/172)
* **records:** deliver alerts, tighten redaction ([774ddd7](https://github.com/TolongLabs/AIRA/commit/774ddd7528fc731c2ec39792cbd9038ff6cc229a))
* **records:** keep the cause of failures ([b6f075f](https://github.com/TolongLabs/AIRA/commit/b6f075f115c820f9c5f0f8fef375a050e1574084)), closes [#122](https://github.com/TolongLabs/AIRA/issues/122)
* **records:** mask only secret env values ([bb50b3a](https://github.com/TolongLabs/AIRA/commit/bb50b3ad0e9caef47ed133852206c52681f93ae4)), closes [#195](https://github.com/TolongLabs/AIRA/issues/195)
* **records:** mask secrets of 4 characters ([ee9b18c](https://github.com/TolongLabs/AIRA/commit/ee9b18cc8eeed9584eccfc61a9d538e5f92bb834)), closes [#159](https://github.com/TolongLabs/AIRA/issues/159)
* **research:** send Claude a schema it accepts ([831b53a](https://github.com/TolongLabs/AIRA/commit/831b53a1a219e8a602ada348ae97d10f76e294e7)), closes [#155](https://github.com/TolongLabs/AIRA/issues/155)
* **tools:** find photos through Exa ([f797532](https://github.com/TolongLabs/AIRA/commit/f7975323e2a557509d46e29f70cfa3993de11473)), closes [#193](https://github.com/TolongLabs/AIRA/issues/193)
* **tools:** refuse only links intake watched ([ba9edb6](https://github.com/TolongLabs/AIRA/commit/ba9edb6093506fe6bdbd0585d34c6fcc82066bd7)), closes [#202](https://github.com/TolongLabs/AIRA/issues/202)
* **turn:** contain storage and uncaught failures ([b309c39](https://github.com/TolongLabs/AIRA/commit/b309c3989225453062a1af65ca3424975778f8de)), closes [#121](https://github.com/TolongLabs/AIRA/issues/121)

## 1.0.0 (2026-11-17)


### Features

* **api:** list the loaded character packs ([81c2955](https://github.com/TolongLabs/AIRA/commit/81c295547b16ff280f21b3f70482e4e4a16ae788))
* **api:** serve the owner site from the core ([c9d1282](https://github.com/TolongLabs/AIRA/commit/c9d1282477530d7e98363168ea3d2bba9dd5cf16))
* **api:** serve the site API read routes ([1caa0ab](https://github.com/TolongLabs/AIRA/commit/1caa0ab01a832bb6e77868908f8bba318ec613d4))
* **api:** set or clear a setting from the site ([710403e](https://github.com/TolongLabs/AIRA/commit/710403e5d30707241eac11ffd59ead7eaa301113))
* **api:** switch a chat on or off from the site ([80eeaba](https://github.com/TolongLabs/AIRA/commit/80eeaba6fa161feca2fa6021d00596504a08f8d1))
* **app:** watch media in the service ([1c95458](https://github.com/TolongLabs/AIRA/commit/1c954583ad674c3062c82efb5292ffad08772b52))
* **character:** add the pack loader ([c245fcc](https://github.com/TolongLabs/AIRA/commit/c245fcceff9b691a58bd720f0f59584654039ec8))
* **config:** add the config schema and loader ([9c1b658](https://github.com/TolongLabs/AIRA/commit/9c1b6580acc57035d14da691b36a76281a1eabef))
* **config:** set the judge to jev-latest ([ecc49c5](https://github.com/TolongLabs/AIRA/commit/ecc49c5594638ceee4f2b0d9ea27c63c0d7b7b6c))
* **core:** add text commands and wire stickers ([05cc887](https://github.com/TolongLabs/AIRA/commit/05cc8878c6e0aa58b899834751b3808384791dc2))
* **core:** wire the service and its entry point ([6bbea5f](https://github.com/TolongLabs/AIRA/commit/6bbea5f476d36852231f05c6664a5da5a71e1011))
* **deploy:** add the pull-deploy updater ([4edfcf8](https://github.com/TolongLabs/AIRA/commit/4edfcf84538499adfdcb0a24224b4abd17dd3b01))
* **format:** add the cleaning chain and renderer ([de6a391](https://github.com/TolongLabs/AIRA/commit/de6a3917aca530fa699f5158ee61f75ecaf54707))
* **format:** add the tool footer and capitals ([c634d7c](https://github.com/TolongLabs/AIRA/commit/c634d7cf43ff4075eea3b9dc7c09f45a4d73aadc))
* **format:** attach files named by receipts ([2877062](https://github.com/TolongLabs/AIRA/commit/28770627b5bd241322824d775b167ab303df79ad))
* **format:** small footer, sources, one bubble ([d0da1cf](https://github.com/TolongLabs/AIRA/commit/d0da1cfa3638e0c8358a47008b0e8ad7d6c750fe))
* **gateway:** add AIRA's gateway patch script ([8562725](https://github.com/TolongLabs/AIRA/commit/8562725e4608481a17c34b1c7043c52307fed751))
* **gateway:** add the bubble and failure helpers ([f752424](https://github.com/TolongLabs/AIRA/commit/f752424763efba95767d07aa5acd42b6c9f161c4))
* **gateway:** add the endpoint ([91ef003](https://github.com/TolongLabs/AIRA/commit/91ef003d15bd5b3e392e3b543fe71dc9a753fcc4))
* **gateway:** add the schedule reconciler ([3cdba1c](https://github.com/TolongLabs/AIRA/commit/3cdba1ceb8351032e4219d0c3d943e709191c65d))
* **gateway:** parse requests and write replies ([b501521](https://github.com/TolongLabs/AIRA/commit/b5015219aec0ba6db6b592f9094c6c4cd4e4b0dd))
* **gateway:** per-chat reaction odds ([95e3122](https://github.com/TolongLabs/AIRA/commit/95e31229e033788f88462937c8326227350946ef))
* **gateway:** read voice and reactions from core ([88b18c8](https://github.com/TolongLabs/AIRA/commit/88b18c860ecc894ef6d4cf0dd1999d55f6cb3011))
* **gateway:** write per-chat voice flags file ([362a787](https://github.com/TolongLabs/AIRA/commit/362a78731d53eca87571335b6a514806de826b6b))
* **harness:** add bench, chat and pack check ([ae5f3be](https://github.com/TolongLabs/AIRA/commit/ae5f3be049cea86181b5d8c460a679ef80f94c63))
* **harness:** add bun run sim ([084e557](https://github.com/TolongLabs/AIRA/commit/084e5579e074b02ea91940b6a8388e28cd30bd3e))
* **harness:** add the chat preview page ([b5bcbad](https://github.com/TolongLabs/AIRA/commit/b5bcbadbadab0abec25da2e7abb087ab75c3a4da))
* **harness:** add the fake bridge ([e2c9968](https://github.com/TolongLabs/AIRA/commit/e2c9968e295bb617c100fc9bc63e51c979916b8a))
* **harness:** add the fake gateway and recordings ([1914cfa](https://github.com/TolongLabs/AIRA/commit/1914cfa7875d7609124643453cda43035476a69c))
* **harness:** draw a fake bridge in the preview ([d329f15](https://github.com/TolongLabs/AIRA/commit/d329f15383c63b22bdef4aa238acf5e8ac7b0187))
* **harness:** model the chat preview messages ([50616df](https://github.com/TolongLabs/AIRA/commit/50616dfca2442d5c0d794ad74ed957f3a2de50b2))
* **harness:** render WhatsApp markup as HTML ([f2a1f08](https://github.com/TolongLabs/AIRA/commit/f2a1f0832c19443eb87c03de92c92b42b41f7e48))
* **harness:** run the core behind the preview ([2c19f56](https://github.com/TolongLabs/AIRA/commit/2c19f562d0255ece3866d41eb906a54586227e5a))
* **judge:** add the hosted judge adapter ([1a31141](https://github.com/TolongLabs/AIRA/commit/1a31141caf0bf5701c081770ffd6820403260754))
* **mcp:** add external tool server support ([a1eb1b8](https://github.com/TolongLabs/AIRA/commit/a1eb1b89af5d53e170ebe8a2d68ca4511b8b6f80))
* **media:** add the media watcher ([ed76597](https://github.com/TolongLabs/AIRA/commit/ed765975849fb95a62e631815eb39628a6fdfc11))
* **media:** map gateway media paths ([6e7edc3](https://github.com/TolongLabs/AIRA/commit/6e7edc3328d9cb263ad78f1faa1a6480d185f0cc))
* **media:** read social posts and watch links ([e681aa2](https://github.com/TolongLabs/AIRA/commit/e681aa2147f4b6ec3cab21b81dd893acf662ba0d))
* **memory:** add the memory migration and dry run ([4f858be](https://github.com/TolongLabs/AIRA/commit/4f858be4fd13469c484c164e6c2cf215ab6e2dca))
* **memory:** add the memory schema and contract ([7df6f6e](https://github.com/TolongLabs/AIRA/commit/7df6f6ee214615e00b7710f091332d9df74d2067))
* **memory:** add the simulator and service test ([69d7668](https://github.com/TolongLabs/AIRA/commit/69d766820f599144a7f598ba16877233ca5c2f6f))
* **memory:** add the store, recall and forget ([3f459f1](https://github.com/TolongLabs/AIRA/commit/3f459f1c71b5ed8b5ca9c148eebbc914bcb04422))
* **memory:** add the write path and wire memory ([03b99d8](https://github.com/TolongLabs/AIRA/commit/03b99d8691daa4c4696348ec7e2de2ba3c4cf93b))
* **migration:** carry over settings and bindings ([6b22ed4](https://github.com/TolongLabs/AIRA/commit/6b22ed4789032d0f3840a6c6d58083b98ce54b83))
* **migration:** read the old memory stores ([118e720](https://github.com/TolongLabs/AIRA/commit/118e720b16e3734499326767cec0c4bb0263f482))
* **models:** add Claude's native API and effort ([faf5f94](https://github.com/TolongLabs/AIRA/commit/faf5f941bd56aabd6f0557efcb71ac0a76179569))
* **models:** add the API runner ([6450fa0](https://github.com/TolongLabs/AIRA/commit/6450fa0d4cc81179fb721c75eea0c05df58f75a5))
* **models:** add the client, fallback and spend ([ddb61e2](https://github.com/TolongLabs/AIRA/commit/ddb61e2cc15a95e57f145690c9966d4eceab53e0))
* **models:** add the subscription transport ([aa7b788](https://github.com/TolongLabs/AIRA/commit/aa7b7882eba9575866f6b81ad05b1e1e2656e7fa))
* **models:** add the subscription transport keys ([f81339d](https://github.com/TolongLabs/AIRA/commit/f81339d718e089741470ba51f1532ce1adf40e02))
* **prompt:** add face groups, beats, face guard ([c47c845](https://github.com/TolongLabs/AIRA/commit/c47c845a8a1f0fe52a4e08b93eb0f6dc9e3546df))
* **prompt:** add mood, reply shape and blocks ([82077c5](https://github.com/TolongLabs/AIRA/commit/82077c5302a4231cc488166d5174fe29e42fc6b1))
* **prompt:** add the harness rules block ([87d9aca](https://github.com/TolongLabs/AIRA/commit/87d9acac59014d5468562da5fd2d28b1d25acc22))
* **records:** add the logger with redaction ([9789aa8](https://github.com/TolongLabs/AIRA/commit/9789aa8972fdb4d003bdb188ef87a569a007bd06))
* **records:** add turn and failure records ([d41057e](https://github.com/TolongLabs/AIRA/commit/d41057e72c7aca85c6c51d5739f9df16e2a500c3))
* **settings:** add reactions and command limit ([138391b](https://github.com/TolongLabs/AIRA/commit/138391b2132acd22cf496241074863f7bf0428fe))
* **settings:** add the settings hierarchy ([1f9a101](https://github.com/TolongLabs/AIRA/commit/1f9a101486647a34f4956979c625c249b974e88c))
* **settings:** per-chat name-call names ([7729321](https://github.com/TolongLabs/AIRA/commit/77293215bcd1379a32f4928cca24c1a6b266ff76))
* **site:** add name call, reactions, cmd limit ([53a5aa9](https://github.com/TolongLabs/AIRA/commit/53a5aa989215be81f21a3ad3f5a28d0735abd242))
* **site:** import the owner site as it is ([408b086](https://github.com/TolongLabs/AIRA/commit/408b0864e70fb7c35865a7c87e2054bf491bb0d4))
* **site:** rebuild Chats on setting levels ([c366a5c](https://github.com/TolongLabs/AIRA/commit/c366a5c41ce2bf4dca3287ad8f541cd0f9a40505))
* **stickers:** pick a mood sticker per reply ([b5609f6](https://github.com/TolongLabs/AIRA/commit/b5609f6ac75a66781d3b2ec13e3613bfd589aa0b))
* **storage:** add recovery, files and snapshots ([8816864](https://github.com/TolongLabs/AIRA/commit/88168642543c42428e7a68cf5634aacecfeae566))
* **storage:** add settings and record tables ([11e4bee](https://github.com/TolongLabs/AIRA/commit/11e4bee049b5543877f8a453a01924333e7c1eec))
* **storage:** add the archive job and report ([106ec4c](https://github.com/TolongLabs/AIRA/commit/106ec4cda1a672c8e912783d0ec3b4a67f527b36))
* **storage:** add the database and migrations ([b18f5a4](https://github.com/TolongLabs/AIRA/commit/b18f5a4bd486063206f20587b32495d2f75ad451))
* **storage:** add turn states and job leases ([f4e1625](https://github.com/TolongLabs/AIRA/commit/f4e1625013b3050110e21e76f585e1f5e58231ad))
* **storage:** export a read-only opener ([6b2f1cb](https://github.com/TolongLabs/AIRA/commit/6b2f1cb0f2127154d5e627bb02ffbdf296993b60))
* **storage:** share the lessons tables ([f25921d](https://github.com/TolongLabs/AIRA/commit/f25921df26aaed4d91cfc1d5b439670b452e4a22))
* **tools:** accept commands anywhere in a message ([1c6d10b](https://github.com/TolongLabs/AIRA/commit/1c6d10b08e91352e42aa8ab9b55d141f3772dd3e))
* **tools:** add command routing to the contract ([66416d6](https://github.com/TolongLabs/AIRA/commit/66416d67d449f809eb7d209e4dd90757dc2ec213))
* **tools:** add the lessons and library tools ([bd3ddde](https://github.com/TolongLabs/AIRA/commit/bd3ddde6345bfdb7e3304600576712281673fab6))
* **tools:** add the lessons schema and port ([5bc6505](https://github.com/TolongLabs/AIRA/commit/5bc65057a295a9a2382f6d1de496a760c25d177f))
* **tools:** add the registry and the core tools ([aa4f1d2](https://github.com/TolongLabs/AIRA/commit/aa4f1d2d9f35b3464d17a24865010489425c3f3c))
* **tools:** add the tool contract and tables ([fdf39d3](https://github.com/TolongLabs/AIRA/commit/fdf39d33b671b1cde3f63e62f2efdaa26d4bd40e))
* **tools:** build the page reader in ([9d97d5a](https://github.com/TolongLabs/AIRA/commit/9d97d5af60259a07bb59856c344be52134100c24))
* **tools:** port the owner tools ([2846223](https://github.com/TolongLabs/AIRA/commit/2846223a9dbd945a6fc4b2bbfc7d95288f022562))
* **tools:** search the web with Exa ([dd139be](https://github.com/TolongLabs/AIRA/commit/dd139bec4516ac3c03f57664db71a231aae6a9f2))
* **tools:** share the lessons library ([c0776b1](https://github.com/TolongLabs/AIRA/commit/c0776b10e88b70d2a09c9962c4c3cb3913017749))
* **tools:** tools per message per chat ([ec2204d](https://github.com/TolongLabs/AIRA/commit/ec2204d22c0562f16d995dbe21e264cadfd8c22c))
* **turn:** add the turn pipeline ([389609d](https://github.com/TolongLabs/AIRA/commit/389609d0574aeeff6d0319537cba17c6ade8306e))
* **turn:** fire reminders from the gateway ([c647637](https://github.com/TolongLabs/AIRA/commit/c647637e5441fecb9ea30d8f7bdbf91010b6cd1e))
* **turn:** give the model a quoted message ([3dc55e3](https://github.com/TolongLabs/AIRA/commit/3dc55e358327ea01ae029b6479606126fc4f58ed))
* **turn:** read media before the model runs ([34cc1a2](https://github.com/TolongLabs/AIRA/commit/34cc1a21ade37d8d6e769d9b7461392291cdb1db))
* **turn:** run the owner's gateway jobs ([1db439c](https://github.com/TolongLabs/AIRA/commit/1db439c2f4530660202fbd2eaa44caca7df640f8))


### Bug Fixes

* **build:** leave the simulator out of the image ([fb99f20](https://github.com/TolongLabs/AIRA/commit/fb99f202b9ce941e3409237c89bfa864898289ce))
* **format:** write both footer lines in italics ([b1146c7](https://github.com/TolongLabs/AIRA/commit/b1146c7429a6b3d5340353207c49c7ab97226fc8))
* **gateway:** answer by the measured contract ([fbc3f83](https://github.com/TolongLabs/AIRA/commit/fbc3f83d5c2c2159fb8de877958749ae7bdcd0c7))
* **gateway:** answer replies to the bot ([68768cb](https://github.com/TolongLabs/AIRA/commit/68768cb03792bf568dcfdd7bedcfc6a22a3cc536))
* **gateway:** drop scope markers when tagging ([fc03de8](https://github.com/TolongLabs/AIRA/commit/fc03de81c526f44ba0f0ac9561aaa0b2de4510bd))
* **gateway:** keep one backup per patch ([908d5f7](https://github.com/TolongLabs/AIRA/commit/908d5f7835559663d57bc7e671ad31dc07d4fbb5))
* **gateway:** no typing when name call is off ([de114f3](https://github.com/TolongLabs/AIRA/commit/de114f34fad933a93f7c418347f424adb8292249))
* **gateway:** read sender names and mentions ([1d0b00f](https://github.com/TolongLabs/AIRA/commit/1d0b00f9fce6901aa66f535b73a3fb1d2bf10d51))
* **gateway:** tick cron every 10 s, watch file ([4709185](https://github.com/TolongLabs/AIRA/commit/47091854eab1dab96e41c74357c1e3f885a94d2e))
* **harness:** apply the simulator QA findings ([fb3f9a9](https://github.com/TolongLabs/AIRA/commit/fb3f9a91c4bcbc5868b392e60bf91b0b39fe7c58))
* **harness:** fit the preview header on a phone ([6b43811](https://github.com/TolongLabs/AIRA/commit/6b43811a8494e4349fb19da132788f4c14e2fb7c))
* **mcp:** end a slow external call as a timeout ([6c0cd76](https://github.com/TolongLabs/AIRA/commit/6c0cd766c5661357baefa3824e2eab3fc9978e47))
* **memory:** verify a note against the member ([cbd22a5](https://github.com/TolongLabs/AIRA/commit/cbd22a5c2f8da069f36ee9302eea081564517fe1))
* **models:** read a spent subscription as a limit ([b00df68](https://github.com/TolongLabs/AIRA/commit/b00df68cea87802d8abfd0fcaeea4d19f46d51c9))
* **prompt:** label code-written replies on replay ([39df65e](https://github.com/TolongLabs/AIRA/commit/39df65ebb333978c9fbc6533ff535ac6e4c6f59c))
* **prompt:** stop repeating openers and endings ([b6027ab](https://github.com/TolongLabs/AIRA/commit/b6027aba7cf08cf582abbd1b6a01e9a7282ce49a))
* **site:** use an invented phone example ([6a84f57](https://github.com/TolongLabs/AIRA/commit/6a84f577b89c07e3f487dbde5b8f05ed51988d60))
* **storage:** alert on every disk guard level ([b8435e1](https://github.com/TolongLabs/AIRA/commit/b8435e1f221f6357bca39dd3a13bb628d2047191))
* **storage:** honour the archive switch ([b733e3a](https://github.com/TolongLabs/AIRA/commit/b733e3ac6354f9b61a176386dbcfa679a8a99f4d))
* **storage:** prune without export when off ([bd07887](https://github.com/TolongLabs/AIRA/commit/bd07887f55e5244ffdd56191ffaaa80d7222d198))
* **tools:** answer commands in plain words ([db8c58f](https://github.com/TolongLabs/AIRA/commit/db8c58fab588a0b2fe6005f2c2645a94adb84f10))
* **tools:** drop end punctuation in /reminders ([f5c120a](https://github.com/TolongLabs/AIRA/commit/f5c120a7003b40131985d265d91806fe93a993ab))
* **turn:** answer [@mentions](https://github.com/mentions) in groups again ([efe25a3](https://github.com/TolongLabs/AIRA/commit/efe25a3760d30dc9799e6f8202e8ec1ce24efae6))
* **turn:** honour name call off for any name ([00139d1](https://github.com/TolongLabs/AIRA/commit/00139d13c9d179ac4d7a8400e3b854f67c5b2717))
* **turn:** run each command as its own turn ([9f4c597](https://github.com/TolongLabs/AIRA/commit/9f4c597cb09f60fb32bdbd809d74538d94ad7076))
