# T-102 historical standalone evidence correspondence

V-262/d47bded and V-272/bab922e have identical bytes for the five browser targets and two runner files below. V-275 records 27/27 PASS at actual 1440x900,1280x900,400x860, including 17 nested lifecycle assertions per viewport. V-272 adds workspace bootstrap/outcome code not exercised by that run. Later null-context changes and the updated workspace fixture require their own check. This correspondence does not prove current full-shell integration or production activation.

| Path | SHA256 in both retained source kits |
| --- | --- |
| test/message-panes.html | b40e289239762f15b4a19f31c7c0f23042ebaa4ed475b76ede9bc3ae4dbcea0e |
| src/web/message-panes.js | 7bbc61fdfc310d1846ac56ea8465075f42188b115db2c715d9842462cfa7f97c |
| src/web/message-state.js | 6b0ef214e499958f9d9243960d52722a26372bd8c6166beec50fc1553c11119d |
| src/web/message-renderer.js | 1f7f19581e8a07a8123923e0211b47cc757cbfd8faecdcdafe17c28f65a22f77 |
| src/web/message-panes.css | 7df6817fb33bae779ec2e14a1a06837e37e38d377a46804c47123f92d6f989ed |
| test/check-panes.mjs | ab337743ab28ba89bc1c58f86c09481afe28755ce283143fb9b623dfd86b81b9 |
| test/verify-panes.mjs | 6427f9bcd129dfeae8663334eae6d84f0ce10e77b11121e5f1f29b86cd2e7d56 |

Inspected retained PNGs: V-278 (1440 final), V-279 (1280 final), V-280 (400 final), V-281 (1440 Attention outcomes), V-282 (400 arranged). Desktop panes and composers readable; narrow active pane/tabs and Move controls visible. Narrow final shows only the first outcome row at bottom; scrolling/outcome reachability is not established by that still image.

Correction to helper summary V-276: trusted-draft stage inserts text only and is not visual pasted-image proof. No attachment thumbnail appears in the five retained PNGs. Attachment, FileReader/post-failure retention and controller-disposal assertions are DOM/test evidence. V-275 lists 12 screenshots; seven others and launcher/cleanup logs were requested from helper65 in C-360. Reported helper home path was unavailable when read here. Do not infer missing images/logs or claim cleanup independently verified from the summary alone. No relaunch requested.

Controlled in-memory companies/transport, synthetic File/drop and FileReader failure are explicit fixture mechanics. CDP trusted text/click/key checks are separate; no real touch, live API/DB/auth or session-cache/model/rename-dialog integration claimed. Independent review must verify this map and retained visuals, as Morgan requested, before phase acceptance.
