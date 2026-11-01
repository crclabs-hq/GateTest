import querystring from 'node:querystring';
export function Panel() {
  const q = querystring.stringify({ q: 'CREATE DATABASE shop' });
  const { data } = useQuery(['docs', 'CREATE DATABASE shop'], () => fetchDocs(q));
  return data;
}
