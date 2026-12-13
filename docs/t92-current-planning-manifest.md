# Headcount management launch manifest

Planning record for T‑42. D‑55/D‑56 set the company identities and paths. D‑63 confirms that `D:/Companies/headcount` holds the app and coordinator, and that Manu is the initial audience through the existing authenticated operator session. Resolve the principal server-side before authorizing company operations.

| Company | ID | Company home | Projects |
| --- | --- | --- | --- |
| OpenWatt | `openwatt` | `D:/Companies/openwatt` | `openwatt`, `openwatt-web`, `openwatt-droid` |
| BeautifulCode | `beautifulcode` | `D:/Companies/beautifulcode` | `rapport`, `tortilla`, `ifritview`, `offcut`, `expedition` |

Each company has its own database in its company home. The app and coordinator share the Headcount location. The registry contains the two companies above. The initial dispatch cap is zero.

## Organisation

Each company manager has project leads and two sibling support pools, one for reviewers and one for helpers. Project leads own delivery and can spawn workers beneath themselves once dispatch is authorized. Use existing project leads, roles and ticket assignments to represent the organisation.

| BeautifulCode project | Role designed for the project |
| --- | --- |
| `offcut` | **Product manager**. A hands-on engineer who owns the project like an epic, does most of the implementation personally, and spawns sub-agents for tangential work. |
| `rapport` | The Offcut model is an option pending Manu’s choice. |
| `tortilla`, `ifritview` | Use Headcount’s project manager and delivery-worker workflow. |
| `expedition` | Project lead with role details to be supplied. |

The eight `D:/Code/<project>` directories are repository references. Appointments and ticket workdir grants are unset. Manu starts the first agents after worker dispatch is authorized. This revision supersedes the deployment placeholders and generic BeautifulCode role descriptions in V‑337 for planning.

## Release evidence and authority

- Verify the app entry in two disposable homes. Switch companies, exercise existing role, staff and project management, and verify same-ID isolation. Delayed writes and reconciliation must retain the originating company across switches.
- Review the exact revision and configuration, server-side authenticated principal mapping, company isolation, dispatch-off enforcement, and seed and rollback plan before a live mount. Record explicit approval for provisioning, access changes, restart and activation.
- Keep native worker and probe dispatch disabled pending the separate T‑92/T‑115 service, admission and recovery disposition. The manifest is a planning document.
