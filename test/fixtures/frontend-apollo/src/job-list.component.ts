import { Component } from '@angular/core';
import { JobService } from './job.service';

@Component({ selector: 'app-job-list', template: '' })
export class JobListComponent {
  rows: any[] = [];

  constructor(private service: JobService) {}

  load() {
    this.service.jobs(20).subscribe((res: any) => {
      this.rows = res.data.jobs;
      res.data.jobs.forEach((job: any) => console.log(job.name, job.owner.name));
    });
  }

  loadRenamed() {
    this.service.renamed().subscribe((res: any) => res.data.jobs.map((job: any) => job.title));
  }
}
