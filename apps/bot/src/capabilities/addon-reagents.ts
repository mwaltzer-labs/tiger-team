import { MATERIALS } from "./disenchant.ts";

export const reagents = new Set([
  ...Object.keys(MATERIALS).map(Number),
  13463, 13464, 13465, 13466, 13467, 13468, 8838, 8846, 8925, 12811, 12808, 7080, 7078, 7068, 12359, 12360, 12655, 8170, 14047, 14227, 12810, 18512, 18562, 11371,
]);
