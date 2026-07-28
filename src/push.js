'use strict';

const fs = require('fs');
const path = require('path');
const webpush = require('web-push');

const config = require('./config');

const KEY_FILE = path.join(config.STATE_DIR, 'vapid.json');
const SUBS_FILE = path.join(config.STATE_DIR, 'push-subscriptions.json');

/** Push service responses that mean the subscription is permanently dead. */
const GONE = new Set([404, 410]);

/**
 * Web Push notifications for "the agent is waiting on you".
 *
 * Subscriptions are stored on disk rather than in memory: a phone subscribes
 * once and must keep receiving notifications across daemon restarts, which is
 * the entire point of the autostart task.
 *
 * Nothing leaves the machine except the encrypted payload the browser's own
 * push service relays — no third-party notification provider is involved.
 */
class PushService {
  constructor() {
    this.keys = this.#loadKeys();
    this.subscriptions = this.#loadSubscriptions();
    webpush.setVapidDetails('mailto:code-mirror@localhost', this.keys.publicKey, this.keys.privateKey);
  }

  #loadKeys() {
    try {
      return JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    } catch {
      config.ensureStateDir();
      const keys = webpush.generateVAPIDKeys();
      fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
      return keys;
    }
  }

  #loadSubscriptions() {
    try {
      const parsed = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  #save() {
    config.ensureStateDir();
    fs.writeFileSync(SUBS_FILE, JSON.stringify(this.subscriptions, null, 2), { mode: 0o600 });
  }

  get publicKey() {
    return this.keys.publicKey;
  }

  subscribe(subscription) {
    if (!subscription?.endpoint) throw new Error('subscription needs an endpoint');
    // Re-subscribing from the same device replaces rather than duplicates.
    this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
    this.subscriptions.push(subscription);
    this.#save();
    return this.subscriptions.length;
  }

  unsubscribe(endpoint) {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== endpoint);
    if (this.subscriptions.length !== before) this.#save();
    return before - this.subscriptions.length;
  }

  async send(payload) {
    if (!this.subscriptions.length) return { sent: 0, pruned: 0 };
    const body = JSON.stringify(payload);
    const results = await Promise.allSettled(
      this.subscriptions.map((sub) => webpush.sendNotification(sub, body)),
    );

    // A phone that uninstalled or reset the browser leaves a dead endpoint
    // behind; prune it rather than retrying it forever.
    const dead = [];
    results.forEach((result, i) => {
      if (result.status === 'rejected' && GONE.has(result.reason?.statusCode)) {
        dead.push(this.subscriptions[i].endpoint);
      }
    });
    if (dead.length) {
      this.subscriptions = this.subscriptions.filter((s) => !dead.includes(s.endpoint));
      this.#save();
    }

    return { sent: results.filter((r) => r.status === 'fulfilled').length, pruned: dead.length };
  }
}

module.exports = { PushService, KEY_FILE, SUBS_FILE };
