import * as RivetCloud from "@alchemy.run/rivet/Cloud";

import { deploymentStack, preflight } from "./src/deployment/deployment.ts";

export default deploymentStack(RivetCloud.getCluster, preflight);
