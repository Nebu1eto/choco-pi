import { TOOL_NAME_KEY_SOURCE } from "./tool-name-key.ts";

export function unavailableToolsGuardPreamble(
  toolNames: readonly string[],
  outsideToolNames: readonly string[] = [],
  directOnlyToolNames: readonly string[] = [],
): string {
  const availableTools = JSON.stringify(
    [...toolNames].sort((left, right) => left.localeCompare(right)),
  );
  const outsideTools = JSON.stringify(
    [...outsideToolNames].sort((left, right) => left.localeCompare(right)),
  );
  const directOnlyTools = JSON.stringify(
    [...directOnlyToolNames].sort((left, right) => left.localeCompare(right)),
  );
  return [
    "globalThis.tools=((__codeModeTools,__directPiTools,__directOnlyTools)=>{",
    "const __toolDistance=(a,b)=>{let p=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){let c=[i];for(let j=1;j<=b.length;j++)c[j]=Math.min(c[j-1]+1,p[j]+1,p[j-1]+(a[i-1]===b[j-1]?0:1));p=c;}return p[b.length];};",
    `const __toolKey=${TOOL_NAME_KEY_SOURCE};`,
    "const __toolRank=(a,b)=>{const x=__toolKey(a),y=__toolKey(b),t=Math.max(2,Math.floor(x.length/3)),d=__toolDistance(x,y);return d<=t?d:x.length>=4&&y.includes(x)?t+1:-1;};",
    "const __directOnly=name=>new Error('Code mode tool error [unavailable_tool]: tools.'+name+' is direct-only; call it natively outside exec.');",
    "const __aliases=property=>{const key=__toolKey(property);return key?[...new Set([...__codeModeTools,...__directPiTools,...__directOnlyTools])].filter(name=>__toolKey(name)===key).sort((a,b)=>a.localeCompare(b)):[];};",
    "const __label=name=>name+(__directPiTools.includes(name)&&!__codeModeTools.includes(name)?' (direct Pi tool only)':'');",
    "return new Proxy(globalThis.tools,{",
    "get(target,property,receiver){",
    'if(typeof property==="string"&&!Reflect.has(target,property)){',
    "if(__directOnlyTools.includes(property))throw __directOnly(property);",
    "const aliases=__aliases(property);",
    "if(aliases.length===1&&__directOnlyTools.includes(aliases[0]))throw __directOnly(aliases[0]);",
    "if(aliases.length===1&&Reflect.has(target,aliases[0]))return Reflect.get(target,aliases[0],receiver);",
    "const ambiguous=aliases.length>1;",
    "const suggestions=ambiguous?aliases.map(__label):[...new Set([...__codeModeTools,...__directPiTools])].filter(name=>name!==property).map(name=>({name,d:__toolRank(property,name)})).filter(({d})=>d>=0).sort((a,b)=>a.d-b.d||a.name.localeCompare(b.name)).slice(0,3).map(({name})=>__label(name));",
    "const direct=__directPiTools.includes(property);",
    "throw new Error('Code mode tool error [unavailable_tool]: tools.'+property+(ambiguous?' is ambiguous: it differs only in case or punctuation from several tools.':' is not available in this cell.')+' Close matches: '+(suggestions.join(', ')||'(none)')+'. See ALL_TOOLS for the full catalog. Outside code mode: '+(direct?'yes — '+property+' is registered as a direct Pi tool; call it directly outside exec when active':'no — it is not registered as a direct Pi tool either')+'.');",
    "}",
    "return Reflect.get(target,property,receiver);",
    "}});",
    `})(${availableTools},${outsideTools},${directOnlyTools});`,
  ].join("");
}
