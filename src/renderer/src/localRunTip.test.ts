import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dismissLocalRunTip,
  isLocalRunTipDismissed,
  LOCAL_RUN_TIP_STORAGE_KEY,
  PUBLIC_REPO_URL,
  shouldShowLocalRunTip,
  type TipStorage,
} from './localRunTip.ts';
import { LOCAL_SERVER_NAME, SERVER_NAME } from '../../shared/connectorNames.ts';

function memory(initial: Record<string, string> = {}): TipStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

test('the tip shows in the cloud until dismissed', () => {
  const storage = memory();
  assert.equal(shouldShowLocalRunTip(SERVER_NAME, isLocalRunTipDismissed(storage)), true);
  dismissLocalRunTip(storage);
  assert.equal(storage.data[LOCAL_RUN_TIP_STORAGE_KEY], '1');
  assert.equal(shouldShowLocalRunTip(SERVER_NAME, isLocalRunTipDismissed(storage)), false);
});

test('the tip never shows when the app already runs locally', () => {
  assert.equal(shouldShowLocalRunTip(LOCAL_SERVER_NAME, false), false);
});

test('the tip waits for the connector status (no flash while loading)', () => {
  assert.equal(shouldShowLocalRunTip(null, false), false);
  assert.equal(shouldShowLocalRunTip(undefined, false), false);
  assert.equal(shouldShowLocalRunTip('', false), false);
});

test('blocked or missing storage never breaks the tip', () => {
  const broken: TipStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(isLocalRunTipDismissed(broken), false);
  assert.doesNotThrow(() => dismissLocalRunTip(broken));
  assert.equal(isLocalRunTipDismissed(null), false);
  assert.doesNotThrow(() => dismissLocalRunTip(null));
});

test('the link points to the public distribution repository', () => {
  assert.equal(PUBLIC_REPO_URL, 'https://github.com/euclidesgc/interview-lab-public');
});
