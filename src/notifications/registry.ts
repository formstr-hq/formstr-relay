import { formResponse, formTemplate } from './form-response'
import { Registry } from './types'

export const registry = new Registry([{ rule: formResponse, template: formTemplate }])
