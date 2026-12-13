// Local Serve's explicit management page. No primary API fallback or runtime actions.
export async function installLocalCompanyEntry({configure,fetcher=globalThis.fetch,onOutcome=()=>{},onError=()=>{}}) {
  const request=async({method='GET',path,body,signal})=>{
    const response=await fetcher(path,{method,signal,headers:body===undefined?{}:{'content-type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const value=await response.json();
    if(!response.ok){const error=Error(value.error||'Company request unavailable');error.status=response.status;throw error;}
    return value;
  };
  const bootstrap=await request({path:'/api/company-management'});
  if(!Array.isArray(bootstrap.companies)||!Array.isArray(bootstrap.readPaths))throw Error('Company configuration unavailable');
  return configure({companies:bootstrap.companies,readPaths:bootstrap.readPaths,request,
    read:(company,path,signal)=>request({path:`/api/companies/${encodeURIComponent(company)}/management/${path}`,signal}),
    onOutcome,onError});
}
