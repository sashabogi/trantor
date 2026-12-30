// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: model text is untrusted; validate every field before saving it.
import {maskSecrets} from './floorplan/mask.mjs';
const jargon=/\b(?:MCP server|registry|middleware|ORM|webhook|endpoint)\b|React in a Rust shell/gi;
export function validateName(value){
 const issues=[];
 if(!value)return {issues:['The requested item was missing or the response was not valid JSON.'],value:null};
 for(const[field,limit]of [['name',100],['short',70],['summary',500]]){
  if(typeof value[field]!=='string' || !value[field].trim())issues.push(`${field} must be non-empty text.`);
  else if(value[field].trim().length>limit && field!=='short')issues.push(`${field} is ${value[field].trim().length-limit} characters over its ${limit}-character limit.`);
 }
 if(typeof value.name==='string' && /[/\\]/.test(value.name))issues.push('name must be a human name, without slash characters.');
 for(const word of new Set([value.name,value.short,value.summary].join(' ').match(jargon)||[]))issues.push(`Replace the technical word ${JSON.stringify(word)} with everyday language.`);
 let short=typeof value.short==='string' ? value.short.trim() : '';
 if(short.length>70){const cut=short.slice(0,71),at=cut.search(/\s+\S*$/);if(at>0)short=cut.slice(0,at).trim();else issues.push(`short is ${short.length-70} characters over its 70-character limit and has no word boundary to cut at.`);}
 return {issues,value:issues.length ? null : {name:maskSecrets(value.name.trim()),short:maskSecrets(short),summary:maskSecrets(value.summary.trim())}};
}
