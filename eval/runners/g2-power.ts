/**
 * G2 sample-size formula from the engineering spec §14.4.
 * This file does not measure `s_d`. Without a measured `s_d`, N is not frozen.
 *
 *   N = max(40, ceil((z_{1-α} + z_{1-β})² · s_d² / Δ²))
 *
 * Defaults: α = 0.05 (z = 1.645), power 0.80 (z = 0.842), Δ = 5.
 */

export const G2_Z_ALPHA = 1.645;
export const G2_Z_BETA = 0.842;
export const G2_DELTA = 5;
export const G2_FLOOR = 40;

export function g2SampleSize(
  sd: number,
  zAlpha = G2_Z_ALPHA,
  zBeta = G2_Z_BETA,
  delta = G2_DELTA,
): number {
  if (!Number.isFinite(sd) || sd < 0) {
    throw new Error("s_d must be a finite non-negative number.");
  }
  const z = zAlpha + zBeta;
  const n = Math.ceil((z * z * sd * sd) / (delta * delta));
  return Math.max(G2_FLOOR, n);
}

function isDirectRun(): boolean {
  return Boolean(process.argv[1]?.includes("g2-power"));
}

if (isDirectRun()) {
  const raw = process.argv[2];
  if (raw === undefined || raw.trim() === "") {
    process.stdout.write("s_d is not measured. The G2 sample size is not frozen.\n");
  } else {
    process.stdout.write(`${g2SampleSize(Number(raw))}\n`);
  }
}
