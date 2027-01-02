/**
 * 消息上的非序列化标记（Symbol 键不会被 JSON.stringify 带出）。
 * Responses 转换层给 instructions/developer 转出的 system 消息打标，
 * CodeBuddy 渠道据此把原文前插到首条 user，其它渠道看到的是普通 system。
 */
export const PRESERVE_INSTRUCTIONS = Symbol('gateway.preserveInstructions')
