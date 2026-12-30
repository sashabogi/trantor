// Reduce oversized part evidence through bounded intermediate descriptions; never drop its tail.
export const PART_CHARS=28000;
export function splitPart(item,level=0) {
 const chunks=[];let rows=[],size=0;
 for(const row of item.code){
  if(rows.length && size+row.length+1>PART_CHARS){chunks.push(rows);rows=[];size=0;}
  rows.push(row);size+=row.length+1;
 }
 if(rows.length)chunks.push(rows);
 return chunks.map((code,index)=>({kind:'part',id:`${item.id}~${level}-${index}`,key:`part-summary:${item.id}:${level}:${index}`,part:item.id,code}));
}
export const oversizedPart=item=>item.code.join('\n').length>PART_CHARS;
export async function describeParts(items,processItems,target) {
 let pending=items,level=0;
 while(pending.length){
  const ready=pending.filter(item=>!oversizedPart(item));
  if(ready.length)await processItems(ready,target);
  const large=pending.filter(oversizedPart),summaries={},chunks=large.flatMap(item=>splitPart(item,level));
  if(!chunks.length)break;
  await processItems(chunks,summaries);
  pending=large.map(item=>({...item,code:splitPart(item,level).map(chunk=>JSON.stringify({section:chunk.id,...(summaries[chunk.id]||{summary:'This section could not be described.'})}))}));
  level++;
 }
}
