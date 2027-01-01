import test from 'node:test';
import assert from 'node:assert/strict';
import { SettleGateStore } from '../src/core/store.js';

test('expired result worker preserves established effect evidence', () => {
  for (const effect of ['PASS', 'FAIL']) {
    const store = new SettleGateStore(':memory:', 10);
    try {
      const req = {opId:'lease-evidence', protocol:'core' as const, payload:{}, now:100};
      store.claimOrInspect(req);
      store.reserveEffectAttempt({opId:req.opId, now:100});
      store.db.prepare("UPDATE execution_records SET observed_effect=?, usable_result='INDETERMINATE', mutation_occurred=1, observed_spend_usd=1 WHERE op_id=?").run(effect,req.opId);
      const claim = store.claimOrInspect({...req,now:111});
      assert.equal(claim.kind,'INDETERMINATE');
      const record=store.getRecord(req.opId)!;
      assert.equal(record.observed_effect,effect);
      assert.equal(record.usable_result,'INDETERMINATE');
      assert.equal(record.effect_attempts,1);
      assert.equal(record.observed_spend_usd,1);
    } finally {store.close();}
  }
});
