const samples = [
  '先如说实话：我无法真正“召开”各角色实时开会…\n\n< ｜ ｜ DSML ｜ ｜ calls>\n< ｜ ｜ DSML ｜ ｜ invoke name="virtualcompany_status">\n\n</ ｜ ｜ DSML ｜ ｜ invoke>\n</ ｜ ｜ DSML ｜ ｜ calls>\n负责人 · 2026/12/5 20:44:36',
  '结论：会已登记。\n\n<tool_calls>\n{"name":"vc_status"}\n</tool_calls>\n配额 ¥6 一分没花。',
  '只有正常文字，没有任何标记。',
]

const { sanitizeReply } = await import('../lib/company-api.js')
for (const sample of samples) {
  console.log('---')
  console.log(JSON.stringify(sanitizeReply(sample)))
}
