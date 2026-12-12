// Read-only check from outside the host network. No Runix login required.
import { verifyPublic } from "../../apps/cli/src/verify.ts";

const [provider, target, marker, base] = process.argv.slice(2);
const host = await verifyPublic(provider, target, marker, base);
console.log("PASS", provider, host, "served the expected app over HTTPS");
