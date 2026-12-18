// Dev aid: node dist/test/print-analysis.js <repo>  -> prints analyze_repo JSON
import { analyzeRepo } from "../src/analysis/analyze.js";

console.log(JSON.stringify(analyzeRepo(process.argv[2] ?? "."), null, 1));
