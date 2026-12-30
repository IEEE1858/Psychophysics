// Limits on repeated attempts, for sign-in and registration. Counts live in
// memory: the API is a single process, and losing them on a restart is harmless.

const MAX_KEYS = 50_000;

// Allows `limit` hits per key in each `windowMs`, counted from the key's first hit.
function createLimiter({ limit, windowMs }) {
  const entries = new Map();

  function current(key) {
    const entry = entries.get(key);
    if (entry && entry.resetAt <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  setInterval(() => [...entries.keys()].forEach(current), windowMs).unref();

  return {
    // Seconds until this key may try again, or 0 if it may now.
    retryAfter(key) {
      const entry = current(key);
      return entry && entry.count >= limit ? Math.ceil((entry.resetAt - Date.now()) / 1000) : 0;
    },
    hit(key) {
      const entry = current(key);
      if (entry) {
        entry.count += 1;
        return;
      }
      if (entries.size >= MAX_KEYS) {
        // Drop the oldest rather than let invented keys use up memory.
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, { count: 1, resetAt: Date.now() + windowMs });
    },
    clear(key) {
      entries.delete(key);
    },
  };
}

// The key for a client address. An IPv6 customer usually holds a whole /64, so
// counting single addresses would let one machine have as many tries as it likes.
function addressKey(ip) {
  const address = String(ip).replace(/^::ffff:(?=\d+\.)/i, "");
  if (!address.includes(":")) {
    return address;
  }
  const [head, tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    groups.push(...Array(Math.max(0, 8 - groups.length - end.length)).fill("0"), ...end);
  }
  return groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":");
}

// Guards one kind of password check. Only failures count, both per address and
// per account name, because someone guessing at one account can switch addresses.
function createSignInGuard({ perAddress, perName, windowMs }) {
  const addresses = createLimiter({ limit: perAddress, windowMs });
  const names = createLimiter({ limit: perName, windowMs });
  const nameKey = (name) => String(name).trim().toLowerCase().slice(0, 254);

  return {
    retryAfter: (ip, name) =>
      Math.max(addresses.retryAfter(addressKey(ip)), names.retryAfter(nameKey(name))),
    failed(ip, name) {
      addresses.hit(addressKey(ip));
      names.hit(nameKey(name));
    },
    succeeded: (name) => names.clear(nameKey(name)),
  };
}

function tooManyAttempts(res, seconds) {
  const minutes = Math.ceil(seconds / 60);
  return res
    .status(429)
    .set("Retry-After", String(seconds))
    .json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
}

module.exports = { createLimiter, createSignInGuard, addressKey, tooManyAttempts };
