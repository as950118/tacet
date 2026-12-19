package com.example.api;

import lombok.Getter;
import lombok.Setter;

public abstract class AbstractBaseAction {
    public static final String SUCCESS = "success";

    protected @Getter @Setter ResponseBodyDto<Object> responseBodyDto = new ResponseBodyDto<Object>();
}
