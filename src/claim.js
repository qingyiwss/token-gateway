/**
 * 每日签到 / 领取积分（兼容入口）：实现已按渠道拆到 src/claim/{buddy,raccoon}.js（021 P2）。
 * 保留本文件只为既有 import 路径不变。
 */

export { fetchBuddyCheckinStatus, claimBuddyCheckin } from './claim/buddy.js'
export {
  beijingDayKey,
  billItems,
  todayGrantOf,
  fetchRaccoonClaimStatus,
  signInRaccoon,
  prepareRaccoonClaim,
  claimRaccoonPoints,
} from './claim/raccoon.js'
