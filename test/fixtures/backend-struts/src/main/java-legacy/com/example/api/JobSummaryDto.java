package com.example.api;

import java.util.List;
import lombok.Data;

@Data
public class JobSummaryDto {
    private String jobId;
    private int total;
    private List<String> lots;
}
