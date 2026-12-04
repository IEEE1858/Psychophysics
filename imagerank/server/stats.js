// Summary statistics for the admin analytics dashboard (issue #24).
// Ignores null/undefined/non-finite values so unanswered selections don't skew
// the result. Standard deviation is the *sample* std (n - 1 denominator), the
// convention for study data; it is 0 when there is a single observation.
function summarize(values) {
  const nums = (values || [])
    .filter((value) => value != null && value !== "" && Number.isFinite(Number(value)))
    .map(Number);

  const n = nums.length;
  if (n === 0) {
    return { n: 0, min: null, max: null, mean: null, std: null };
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const value of nums) {
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
  }
  const mean = sum / n;

  let std = 0;
  if (n > 1) {
    let squaredError = 0;
    for (const value of nums) {
      squaredError += (value - mean) ** 2;
    }
    std = Math.sqrt(squaredError / (n - 1));
  }

  return { n, min, max, mean, std };
}

// Natural log of the gamma function (Lanczos approximation, z > 0).
const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];
function logGamma(z) {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const x = z - 1;
  const t = x + 7.5;
  let sum = 0.99999999999980993;
  LANCZOS.forEach((coefficient, i) => {
    sum += coefficient / (x + i + 1);
  });
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

// Regularized incomplete beta function I_x(a, b), by continued fraction.
function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // The fraction converges quickly only on this side of the mean.
  if (x > (a + 1) / (a + b + 2)) return 1 - incompleteBeta(1 - x, b, a);

  const tiny = 1e-300;
  const guard = (value) => (Math.abs(value) < tiny ? tiny : value);
  let c = 1;
  let d = 1 / guard(1 - ((a + b) * x) / (a + 1));
  let fraction = d;
  for (let m = 1; m <= 500; m += 1) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 / guard(1 + even * d);
    c = guard(1 + even / c);
    fraction *= d * c;
    const odd = (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 / guard(1 + odd * d);
    c = guard(1 + odd / c);
    fraction *= d * c;
    if (Math.abs(d * c - 1) < 1e-14) break;
  }
  const front = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  return (Math.exp(front) * fraction) / a;
}

// Two-sided p-value of Welch's t-test (does not assume equal variances), from
// two summarize() results. Null if either side has fewer than two values.
function welchPValue(a, b) {
  if (a.n < 2 || b.n < 2) return null;
  const va = a.std ** 2 / a.n;
  const vb = b.std ** 2 / b.n;
  const difference = a.mean - b.mean;
  // No spread on either side (allowing for float rounding).
  if (va + vb < 1e-20) return Math.abs(difference) < 1e-9 ? 1 : 0;
  const tSquared = difference ** 2 / (va + vb);
  const df = (va + vb) ** 2 / (va ** 2 / (a.n - 1) + vb ** 2 / (b.n - 1));
  return incompleteBeta(df / (df + tSquared), df / 2, 0.5);
}

// Holm-Bonferroni adjusted p-values, in input order. Keeps the chance of any
// false positive across the whole set at the chosen alpha.
function holmAdjust(pValues) {
  const adjusted = new Array(pValues.length);
  let running = 0;
  pValues
    .map((p, index) => ({ p, index }))
    .sort((left, right) => left.p - right.p)
    .forEach(({ p, index }, rank) => {
      running = Math.max(running, Math.min(1, p * (pValues.length - rank)));
      adjusted[index] = running;
    });
  return adjusted;
}

module.exports = { summarize, welchPValue, holmAdjust };
