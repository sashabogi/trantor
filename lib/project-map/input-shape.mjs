// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: parsed project data is untrusted; only structural types leave this boundary.
import {extname,basename} from 'node:path';
import {parseDocument} from 'yaml';
import {parse as parseToml} from 'smol-toml';
import {maskSecrets} from './floorplan/mask.mjs';
export const INPUT_POLICY=2;
// Unrecognised keys may be people's names, account IDs or other row values. Never echo them.
const FIELDS=new Set('id name first_name last_name email phone address city country date time timestamp type status value values count total price amount currency quantity title description items records rows patients users orders settings config enabled version properties required fields columns data result results error message code port host path url method table schema adult child sailing sailings seats from to'.split(' '));
const safeKey=key=>FIELDS.has(key.toLowerCase()) ? key : null;
export function inputKind(file) {
 const path=file.path.replace(/\\/g,'/'), ext=extname(path).toLowerCase();
 if (basename(path)==='SKILL.md') return 'skill';
 if (/^readme(?:\.(?:md|markdown|txt|rst))?$/i.test(basename(path)) || /(?:^|\/)docs?\//i.test(path) && ['.md','.markdown','.txt','.rst'].includes(ext)) return 'source';
 if (['.txt','.md','.markdown','.rst'].includes(ext)) return 'length';
 if (['.json','.jsonl','.ndjson','.yaml','.yml','.csv','.tsv','.sql','.toml','.ini','.env','.xml'].includes(ext) || ['data','config'].includes(file.category)) return 'shape';
 return 'source';
}
const oneLine=(value,limit)=>typeof value==='string' ? value.replace(/\s+/g,' ').trim().slice(0,limit) : '';
/** Name and description from the head of a SKILL.md, the two fields written for others to read; nothing below the head. */
export function skillHead(raw) {
 const head=/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)?.[1];
 if(!head)return null;
 let fields=null;
 try{const doc=parseDocument(head,{uniqueKeys:true});if(!doc.errors.length)fields=doc.toJS({maxAliasCount:10});}catch{}
 // An unquoted colon in a description is common and not valid YAML: then only the field's own line counts.
 const line=key=>new RegExp(`^${key}:[ \\t]+(\\S.*)$`,'m').exec(head)?.[1].replace(/^[|>][+-]?$/,'').replace(/\s+#.*$/,'');
 const read=key=>fields ? fields[key] : line(key);
 const name=oneLine(read('name'),100),description=oneLine(read('description'),1000);
 return description ? {name,description} : null;
}
/** What a part of nothing but private notes says about itself. No agent is asked: it would only see their length. */
export function notesText(files) {
 if(!files.length || files.some(f=>inputKind(f)!=='length'))return null;
 const n=files.length,what=files.every(f=>extname(f.path).toLowerCase()!=='.txt') ? 'note' : 'text file';
 return `${n.toLocaleString('en-US')} ${n===1 ? `${what}. Its` : `${what}s. Their`} contents aren't sent.`;
}
function structure(value,depth=0) {
 if (value===null) return 'null';
 if (Array.isArray(value)) return {type:'array',rows:value.length,item:depth<3 && value.length ? structure(value[0],depth+1) : 'not expanded'};
 if (typeof value!=='object') return typeof value;
 const entries=Object.entries(value), fields={};let unnamed=0, example;
 for(const [key,item]of entries){const name=safeKey(key);if(name && depth<3)fields[name]=structure(item,depth+1);else{unnamed++;example ??= item;}}
 const result={type:'object',entries:entries.length,fields};
 if(unnamed){result.unnamedEntries=unnamed;result.entry=depth<3 ? structure(example,depth+1) : 'not expanded';}
 return result;
}
function csv(text,delimiter) {
 const rows=[];let row=[],field='',quoted=false,afterQuote=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];
  if(quoted){if(c==='"'){if(text[i+1]==='"'){field+='"';i++;}else{quoted=false;afterQuote=true;}}else field+=c;continue;}
  if(c==='"' && !field && !afterQuote){quoted=true;continue;}
  if(c===delimiter){row.push(field);field='';afterQuote=false;continue;}
  if(c==='\n' || c==='\r'){if(c==='\r' && text[i+1]==='\n')i++;row.push(field);rows.push(row);row=[];field='';afterQuote=false;continue;}
  if(afterQuote || c==='"')throw Error('Invalid delimited record');field+=c;
 }
 if(quoted)throw Error('Unterminated record');
 if(field || row.length || afterQuote){row.push(field);rows.push(row);}
 const [header,...records]=rows;if(!header || records.some(r=>r.length!==header.length))throw Error('Invalid table');
 return {type:'table',rows:records.length,columns:header.map((key,i)=>({name:safeKey(key)||`column ${i+1}`,type:records.length && records.every(r=>/^-?\d+(?:\.\d+)?$/.test(r[i])) ? 'number' : 'text'}))};
}
function sqlSchema(text) {
 // Discard comments, quoted values and COPY payloads before recognising declarations.
 const sql=text.replace(/\bCOPY\b[^;]*;[\s\S]*?(?:\r?\n\\\.(?:\r?\n|$)|$)/gi,'').replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|\$([A-Za-z_][\w]*|)\$[\s\S]*?\$\1\$|'(?:''|[^'])*'/g,' ');
 const tables=[];
 for(const match of sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][\w]*)\s*\(([^;]*)\)\s*;/gi)) {
  const columns=[];
  for(const field of match[2].split(',')) {const col=/^\s*([a-z_][\w]*)\s+(TEXT|VARCHAR|CHAR|INTEGER|INT|BIGINT|SMALLINT|REAL|FLOAT|DOUBLE|DECIMAL|NUMERIC|BOOLEAN|BOOL|DATE|TIMESTAMP|JSONB?|BLOB|UUID)\b/i.exec(field);if(col)columns.push({name:safeKey(col[1])||`column ${columns.length+1}`,type:col[2].toLowerCase()});}
  tables.push({name:safeKey(match[1])||'table',columns});
 }
 if(!tables.length)throw Error('No safe table declaration');return {type:'sql',tables};
}
/** No literal data values, comments, defaults or unknown keys are returned. */
export function dataExcerpt(raw,file) {
 const kind=inputKind(file);
 if(kind==='skill'){const head=skillHead(raw);if(head)return maskSecrets(JSON.stringify(head));}
 if(kind==='length' || kind==='skill')return `File length: ${raw.length} characters.`;
 try{
  const ext=extname(file.path).toLowerCase();let result;
  if(ext==='.csv' || ext==='.tsv') result=csv(raw,ext==='.csv'?',':'\t');
  else if(ext==='.sql')result=sqlSchema(raw);
  else if(ext==='.json')result=structure(JSON.parse(raw));
  else if(['.jsonl','.ndjson'].includes(ext))result=structure(raw.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)));
  else if(['.yaml','.yml'].includes(ext)){const doc=parseDocument(raw,{uniqueKeys:true});if(doc.errors.length || doc.warnings.length)throw Error('Unsupported YAML');result=structure(doc.toJS({maxAliasCount:10}));}
  else if(ext==='.toml')result=structure(parseToml(raw));
  else return null;
  return JSON.stringify(result).slice(0,6000);
 }catch{return null;}
}
