import { gql } from '@apollo/client';
import { client } from './apollo';

const CREATE_DATABASE = gql`
  mutation CreateDatabase($name: String!) { createDatabase(name: $name) { id } }
`;

export async function listDatabases() {
  const { data } = await client.query({ query: gql`query { databases { name } }` });
  return data.databases;
}

export async function addDatabase(name: string) {
  try {
    await client.mutate({ mutation: CREATE_DATABASE, variables: { name } });
  } catch (e) {
    console.warn('create failed', e);
    throw e;
  }
}
