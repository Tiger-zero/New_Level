export type Question = {
  type: 'text' | 'single' | 'number' | 'date'
  optional?: boolean
  options?: string[]
}
export type FormDefinition = { fields: string[]; questions?: Question[] }
export type FieldStats = {answered: number; total?: string; counts?: Record<string,number>}

const typeLabels = { text:'文字', single:'单选', date:'日期', number:'数字' }
const textQuestion:Question = {type:'text'}
export function labels(value:string) {
  return value.trim() ? value.trim().split('\n').map(title => title.trim()) : []
}

// Editing the question labels must not move a choice list or optional flag
// onto a different question if the author inserts or rearranges lines.
export function reorderQuestions(before:string[], after:string[], questions:Question[]) {
  return after.map((title,i) => {
    const index = before.indexOf(title)
    if (index >= 0) return questions[index] ?? textQuestion
    if (before.length === after.length && !after.includes(before[i])) return questions[i] ?? textQuestion
    return textQuestion
  })
}

export function QuestionSetup({fields, questions, disabled, onChange}: {
  fields:string[]; questions:Question[]; disabled:boolean; onChange: (questions:Question[]) => void
}) {
  function update(i:number,question:Question) {
    const next = fields.map((_,j) => j===i ? question : questions[j] ?? textQuestion)
    onChange(next)
  }
  if (!fields.length) return null
  return <details className="form-config" open={questions.some(q => q.type!=='text' || q.optional) || undefined}>
    <summary>设置题型和选填</summary>
    {fields.slice(0,12).map((field,i) => {
      const q = questions[i] ?? textQuestion
      return <fieldset disabled={disabled} key={i}>
        <legend>{i+1}. {field}</legend>
        <div className="field-tools">
          <select aria-label={field+'的题型'} value={q.type} onChange={e => {
            const type = e.target.value as Question['type']
            update(i,{type,optional:q.optional,options:type==='single' ? ['',''] : undefined})
          }}>
            {Object.entries(typeLabels).map(([key,value]) => <option key={key} value={key}>{value}</option>)}
          </select>
          <label><input type="checkbox" aria-label={field+'设为选填'} checked={!!q.optional}
            onChange={e => update(i,{...q,optional:e.target.checked})}/>选填</label>
        </div>
        {q.type==='single' && <label>选项 · 每行一项，共 2 至 20 项
          <textarea aria-label={field+'的选项'} rows={3} value={q.options?.join('\n')} placeholder={'上午场\n下午场'}
            onChange={e => update(i,{...q,options:e.target.value.split('\n')})}/>
        </label>}
      </fieldset>
    })}
  </details>
}

export function QuestionFields({form, disabled}: {form: FormDefinition; disabled:boolean}) {
  return <div className="form-inputs">
    {form.fields.map((field,i) => {
      const q = form.questions?.[i] ?? textQuestion
      const attrs = { 'aria-label': field, name:'answer', required:!q.optional, disabled }
      return <label key={field}>
        <span><span>{field}</span> {q.optional && <small>选填</small>}</span>
        {q.type==='single' ? <select {...attrs} defaultValue="">
          <option value="">请选择</option>
          {q.options?.map(option=><option key={option} value={option}>{option}</option>)}
        </select> : q.type==='date' ? <input {...attrs} type="date" min="0001-01-01" max="9999-12-31"/> :
          q.type==='number' ? <input {...attrs} type="text" inputMode="decimal" maxLength={18}
            pattern="-?[0-9]{1,12}([.][0-9]{1,4})?" placeholder="整数最多 12 位，小数最多 4 位"/> :
          <textarea {...attrs} maxLength={1000} rows={2}/>}
      </label>
    })}
  </div>
}

export function QuestionStats({group}: {group:FormDefinition & {count:number; stats?:FieldStats[]}}) {
  return <details className="form-stats">
    <summary>逐题统计</summary>
    <dl>
      {group.fields.map((label,i) => {
        const q = group.questions?.[i] ?? textQuestion
        const stat = group.stats?.[i]
        return <div key={label}>
          <dt>{label} · {typeLabels[q.type]}{q.optional ? ' · 选填' : ''}</dt>
          <dd>{stat?.answered ?? group.count} 份有效填写
            {q.type==='number' && <span> · 合计 {stat?.total ?? '0'}</span>}
            {q.type==='single' && q.options?.map(option =>
              <div key={option}>{option} · {Object.hasOwn(stat?.counts ?? {},option) ? stat!.counts![option] : 0} 份</div>)}
          </dd>
        </div>
      })}
    </dl>
  </details>
}
