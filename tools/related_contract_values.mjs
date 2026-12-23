#!/usr/bin/env node
// Offline comparison of registered values for related contracts.
//
// node tools/related_contract_values.mjs --input ./release --output ./reports
// node tools/related_contract_values.mjs --help

import { runRelatedContractValuesCli } from "../capabilities/related_contract_values.mjs";

const code = runRelatedContractValuesCli(process.argv.slice(2));
process.exit(code);
