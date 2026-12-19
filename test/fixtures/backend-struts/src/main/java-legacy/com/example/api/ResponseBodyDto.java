package com.example.api;

import lombok.Getter;
import lombok.Setter;

@Getter
@Setter
public class ResponseBodyDto<T> {
    private String code;
    private String message;
    private T data;
}
