export async function login(code, auth) {
  const res = await auth.exchange({ client: "web", code });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  return res.session;
}
