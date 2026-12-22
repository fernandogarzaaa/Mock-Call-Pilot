import { collectEvidence } from "../src/harness/evidence.ts";
import { buildStorage } from "../src/storage/build.ts";

const GARY = "gary-stringham-outreach-and-appointment-setter-sdr";

const storage = await buildStorage(process.env);
const evidence = await collectEvidence(storage, { johan: null, gary: GARY }, process.argv[2]);
console.log(JSON.stringify(evidence, null, 2));
