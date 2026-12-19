import { gql } from 'apollo-angular';

export const JOB_PARTS = gql`fragment JobParts on Job { id name }`;

export const JOBS = gql`
  query Jobs($limit: Int) {
    jobs(limit: $limit) {
      ...JobParts
      owner { name }
      tags
    }
  }
  ${JOB_PARTS}
`;

// `title` is not a field of the schema's Job type.
export const RENAMED_FIELD = gql`
  query Renamed {
    jobs {
      id
      title
    }
  }
`;
