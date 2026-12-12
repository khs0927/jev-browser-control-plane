// Consent persistence + OAuth error mapping for the ChatGPT plugin flow.
// Pure helpers (no Worker APIs besides Response/console) so they stay unit-testable.
export interface RememberConsent {secret:string;subject:string;maxAgeSeconds:number;}
const REMEMBER_SUBJECT='owner';
const REMEMBER_MAX_AGE_SECONDS=30*24*60*60;
const KNOWN_CODES=['invalid_request','invalid_target','unauthorized_client','access_denied','unsupported_response_type','invalid_scope','server_error','temporarily_unavailable'];

export const CONSENT_SECURITY_HEADERS:Record<string,string>={
 'Content-Type':'text/html; charset=utf-8',
 'X-Frame-Options':'DENY',
 'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; form-action 'self'",
 'X-Content-Type-Options':'nosniff',
 'Referrer-Policy':'no-referrer',
 'Cache-Control':'no-store',
};

export function applyConsentSecurityHeaders(headers:Headers):Headers{
 for(const [k,v] of Object.entries(CONSENT_SECURITY_HEADERS))headers.set(k,v);
 return headers;
}

// A remembered approval lets repeat authorizations skip the consent page entirely
// (the GitHub owner hop still runs, but it completes with redirects, no clicks).
// Without CONSENT_SECRET (32+ chars, Worker secret) every authorization shows the page.
export function rememberConsent(env:{CONSENT_SECRET?:string}):RememberConsent|undefined{
 const secret=env.CONSENT_SECRET;
 if(!secret||secret.length<32)return undefined;
 return {secret,subject:REMEMBER_SUBJECT,maxAgeSeconds:REMEMBER_MAX_AGE_SECONDS};
}
// Maps OAuth failures the way the provider docs prescribe: redirect back to the
// client only when the client and its redirect URI were already validated;
// render locally otherwise; never collapse everything into one opaque error.
export function authFailure(error:unknown,route:string):Response{
 try{console.error(JSON.stringify({event:'oauth_request_rejected',route,error_type:error instanceof Error?error.name:typeof error}));}catch{}
 const e=error as {redirectTo?:unknown;description?:unknown;code?:unknown;name?:unknown}|null|undefined;
 if(e&&typeof e.redirectTo==='string'&&e.redirectTo.length>0)return Response.redirect(e.redirectTo,302);
 if(e&&e.name==='CimdFetchError')return new Response('This app could not be verified. Please try again later.',{status:400,headers:{'Content-Type':'text/plain; charset=utf-8'}});
 if(e&&typeof e.code==='string'&&(KNOWN_CODES as string[]).includes(e.code)){
  const detail=typeof e.description==='string'&&e.description.length>0?': '+e.description:'';
  return new Response('Authorization failed ('+e.code+')'+detail+'. Please start again from ChatGPT.',{status:400,headers:{'Content-Type':'text/plain; charset=utf-8'}});
 }
 return new Response('authorization_unavailable',{status:500,headers:{'Content-Type':'text/plain; charset=utf-8'}});
}
