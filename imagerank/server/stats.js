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

// --- Trendline fitting (age-vs-level scatter plots) -------------------------
// Fits linear, quadratic ("polynomial"), and exponential models to a set of
// (x, y) points and keeps whichever best explains the data by R², for the
// age-vs-selected-level scatter plots. Points are plain {x, y} pairs.

function meanOf(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Gaussian elimination with partial pivoting for a small (n<=3) system.
// `matrix` is n rows of n coefficients; `vector` is the n right-hand sides.
// Returns null if the system is singular (e.g. every x is identical).
function solveLinearSystem(matrix, vector) {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivotRow][col])) pivotRow = row;
    }
    if (Math.abs(a[pivotRow][col]) < 1e-10) return null;
    [a[col], a[pivotRow]] = [a[pivotRow], a[col]];

    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / a[col][col];
      for (let k = col; k <= n; k++) a[row][k] -= factor * a[col][k];
    }
  }

  const solution = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = a[row][n];
    for (let col = row + 1; col < n; col++) sum -= a[row][col] * solution[col];
    solution[row] = sum / a[row][row];
  }
  return solution;
}

// Coefficient of determination for `predict` against the actual points. Null
// when every y is identical (R² is undefined, not just zero, there).
function r2For(points, predict) {
  const yMean = meanOf(points.map((p) => p.y));
  let ssRes = 0;
  let ssTot = 0;
  for (const { x, y } of points) {
    ssRes += (y - predict(x)) ** 2;
    ssTot += (y - yMean) ** 2;
  }
  return ssTot === 0 ? null : 1 - ssRes / ssTot;
}

function fitLinear(points) {
  const n = points.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (const { x, y } of points) {
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-10) return null;
  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  const predict = (x) => intercept + slope * x;
  const r2 = r2For(points, predict);
  if (r2 == null) return null;
  return { model: "linear", r2, equation: `y = ${slope.toFixed(4)}x + ${intercept.toFixed(3)}`, predict };
}

// Degree-2 polynomial (the usual default for a "polynomial trendline").
function fitQuadratic(points) {
  if (points.length < 4) return null; // need more points than free parameters
  let Sx = 0, Sx2 = 0, Sx3 = 0, Sx4 = 0, Sy = 0, Sxy = 0, Sx2y = 0;
  for (const { x, y } of points) {
    const x2 = x * x;
    Sx += x;
    Sx2 += x2;
    Sx3 += x2 * x;
    Sx4 += x2 * x2;
    Sy += y;
    Sxy += x * y;
    Sx2y += x2 * y;
  }
  const n = points.length;
  const solution = solveLinearSystem(
    [
      [n, Sx, Sx2],
      [Sx, Sx2, Sx3],
      [Sx2, Sx3, Sx4],
    ],
    [Sy, Sxy, Sx2y],
  );
  if (!solution) return null;
  const [a, b, c] = solution;
  const predict = (x) => a + b * x + c * x * x;
  const r2 = r2For(points, predict);
  if (r2 == null) return null;
  return { model: "polynomial", r2, equation: `y = ${c.toFixed(5)}x² + ${b.toFixed(4)}x + ${a.toFixed(3)}`, predict };
}

// y = a * e^(b*x), fit by linearizing ln(y) = ln(a) + b*x over the points
// where y > 0 (ln(0) is undefined, and a selected level of 0 is common). The
// fit only uses those points, but R² is then scored against every point,
// zeros included, so it's judged on the same basis as the other models.
function fitExponential(points) {
  const positive = points.filter((p) => p.y > 0);
  if (positive.length < 2) return null;
  const logFit = fitLinear(positive.map((p) => ({ x: p.x, y: Math.log(p.y) })));
  if (!logFit) return null;
  const b = logFit.predict(1) - logFit.predict(0);
  const a = Math.exp(logFit.predict(0));
  const predict = (x) => a * Math.exp(b * x);
  const r2 = r2For(points, predict);
  if (r2 == null) return null;
  return { model: "exponential", r2, equation: `y = ${a.toFixed(3)} · e^(${b.toFixed(4)}x)`, predict };
}

// Fits all three models to the same points and keeps whichever has the
// highest R². Returns null if there's too little data, or every candidate
// was singular. `curve` samples the winning model across the data's x range,
// ready to draw as a line.
function bestTrend(points) {
  if (points.length < 2) return null;
  const candidates = [fitLinear(points), fitQuadratic(points), fitExponential(points)].filter(Boolean);
  if (candidates.length === 0) return null;

  const best = candidates.reduce((top, candidate) => (candidate.r2 > top.r2 ? candidate : top));

  const xs = points.map((p) => p.x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const steps = 40;
  const curve = Array.from({ length: steps + 1 }, (_, i) => {
    const x = minX + ((maxX - minX) * i) / steps;
    return { x, y: best.predict(x) };
  });

  return { model: best.model, r2: best.r2, equation: best.equation, curve };
}

module.exports = { summarize, welchPValue, holmAdjust, bestTrend };
