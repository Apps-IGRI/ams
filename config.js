/* IGRI AMS settings for this website.
   googleClientId: the OAuth client ID from Google Cloud (see the setup guide). It is not a secret.
   allowedEmails: Google accounts allowed to use this copy. Leave empty to let anyone with the link sign in;
   each person only ever sees the books in their own Google Drive. */
window.AMS_CONFIG={
  googleClientId:".apps.googleusercontent.com",
  allowedEmails:["nirzar@igri.in","nirzarlakhia@gmail.com"],
  /* IGRI's administrator public key, from the IGRI AMS administrator tool. Lets IGRI issue owner reset codes
     after checking legal paperwork. It is not a secret. Leave null until IGRI has created its keys. */
  adminPublicKey:{"kty":"EC","crv":"P-256","x":"PVMXK9QSoKfANB1IKMUrHFkM_9cvqBht29Rvg0zCF7Q","y":"7nOy4Y-JSqfSB6lZAzepa266Zj3fIerFV9sY1-mDMcg"},
  adminEmail:"nirzar@igri.in"
};
