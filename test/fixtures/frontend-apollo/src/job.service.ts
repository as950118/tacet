import { Injectable } from '@angular/core';
import { Apollo, gql } from 'apollo-angular';
import { JOBS, RENAMED_FIELD } from './queries';

@Injectable({ providedIn: 'root' })
export class JobService {
  constructor(private apollo: Apollo) {}

  jobs(limit: number) {
    return this.apollo.query({ query: JOBS, variables: { limit } });
  }

  renamed() {
    return this.apollo.query({ query: RENAMED_FIELD });
  }

  save(input: object) {
    return this.apollo.mutate({
      mutation: gql`mutation Save($input: JobInput!) { saveJob(input: $input) { id name } }`,
      variables: { input },
    });
  }

  // `job` requires the `id` argument.
  oneWithoutId() {
    return this.apollo.query({ query: gql`{ job { id } }` });
  }

  // The schema has no `jobz` query.
  typo() {
    return this.apollo.query({ query: gql`{ jobz { id } }` });
  }
}
