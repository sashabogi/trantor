import { checkSetup, changeSetup, renderSetup } from './index.mjs';
export const setupArgs = args => args.includes('--setup') || args.includes('--files') || args.includes('--allow') || args.includes('--undo') || (args.includes('--fix') && args[args.indexOf('--fix')+1] && !args[args.indexOf('--fix')+1].startsWith('--'));
export async function setupCli(args,options = {}) {
  const verbs=['--fix','--allow','--undo'].filter(v=>args.includes(v));
  let result; let mutation=false;
  if(verbs.length>1) result={id:'setup',state:'failed',problem:{text:'Choose one action at a time.',steps:[]}};
  else if(verbs.length) {
    mutation=true; const flag=verbs[0]; const id=args[args.indexOf(flag)+1]; const pos=args.indexOf('--value');
    if(!id || id.startsWith('--')) result={id:'setup',state:'failed',problem:{text:`${flag} needs a row id.`,steps:[]}};
    else { const changeOptions={...options}; if(pos>=0) changeOptions.value=args[pos+1] || ''; result=await changeSetup(flag.slice(2),id,changeOptions); }
  } else result=await checkSetup(options);
  const output=args.includes('--json') ? JSON.stringify(result) : mutation || result.state ? [result.id+': '+result.state,result.problem?.text,...(result.problem?.steps || []),...(result.results || []).map(r=>`${r.id}: ${r.state}${r.problem ? ' — '+r.problem.text : ''}`)].filter(Boolean).join('\n') : renderSetup(result,{files:args.includes('--files')});
  const failed=result.state ? ['failed','unknown'].includes(result.state) : !!result.problem || result.rows.some(r=>r.group==='needed' && ['missing','failed','unknown'].includes(r.state));
  return {output,code:failed ? 1 : 0};
}
