package com.example.api;

import lombok.Getter;
import lombok.Setter;

public class StatusAction {
    @Getter private String status = "UP";
    @Getter private boolean ready;
    @Setter private String verbose;

    public String execute() {
        return "success";
    }
}
