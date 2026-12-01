/**
 * "Carry out the plan" in German or English: umsetzen, setz … um, mach nach
 * Plan, wie geplant, implement, mach das, los, go ahead, follow the plan …
 */
export const IMPLEMENT_INTENT =
  /\b(umsetzen|setz\w*\b.*\bum\b|implementier(e|en|st|t)?|implement|ausf(ü|ue)hren|f(ü|ue)hr\w*\b.*\baus\b|mach\w*\s+(es|das|mal|los|weiter|nach|so)|nach\s+(dem\s+|deinem\s+|diesem\s+)?plan|wie\s+geplant|leg\s+los|los\s+geht|go\s+ahead|do\s+it|execute|build\s+it|apply\s+(it|the\s+plan)|follow\s+(the|this|your)\s+plan|according\s+to\s+(the|this|your)\s+plan|start\s+(coding|building))\b|^(go|los|mach|ja\s+mach|yes\s+do\s+it)[\s!.]*$/i
