package com.example.api;

import lombok.Getter;
import lombok.Setter;
import org.springframework.beans.factory.annotation.Autowired;

public class JobAnalysisAction extends AbstractBaseAction {
    @Autowired
    @Setter
    private JobService service;

    @Getter @Setter private String jobId;
    @Setter private Integer pageNo;
    @Getter @Setter private JobFilter filter;
    private String internalOnly;

    public String jobSummaryData() {
        JobSummaryDto dto = service.load(jobId);
        responseBodyDto.setData(dto);
        return SUCCESS;
    }

    public String jobListData() {
        responseBodyDto.setData(service.list(filter));
        return SUCCESS;
    }

    public String create() {
        responseBodyDto.setData(new JobRowDto());
        return SUCCESS;
    }

    public String export() {
        return SUCCESS;
    }
}
