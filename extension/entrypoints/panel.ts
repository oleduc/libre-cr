// The panel, in a file of its own. See `utils/panel-loader.ts`.

import { mountPanel } from "../components/mount";
import { providePanel } from "../utils/panel-loader";

export default defineUnlistedScript(() => providePanel(mountPanel));
