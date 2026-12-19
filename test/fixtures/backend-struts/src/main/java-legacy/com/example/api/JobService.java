package com.example.api;

import java.util.List;

public interface JobService {
    JobSummaryDto load(String jobId);

    List<JobRowDto> list(JobFilter filter);
}
