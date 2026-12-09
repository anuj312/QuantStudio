'use strict';

const { FlowService } = require('./service/flow-service');
const {
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
} = require('./engine/orderblock-ranking');

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const service = new FlowService({
    demo: args.has('--demo'),
    dryRun: args.has('--dry-run'),
  });
  service.start().catch(err => {
    console.error('Fatal error starting Kite Flow Alerts:', service.kite.redact(err?.stack || err));
    process.exit(1);
  });
}

module.exports = {
  FlowService,
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
};
