package dev.tacet.java;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.SAXParseException;
import org.xml.sax.helpers.DefaultHandler;

/** One parsed Struts2 configuration file (`<struts>` root): the subset of it that decides HTTP endpoints. */
record StrutsConfig(String file, List<Constant> constants, List<Package> packages) {

    record Constant(String name, String value) {}

    /**
     * `defaultResultType` is the `<result-type default="true">` declared in this package itself, null when the
     * package declares none; `parents` are the `extends` names, which a result type is inherited through.
     */
    record Package(
            String name,
            String namespace,
            boolean isAbstract,
            String defaultResultType,
            List<String> parents,
            List<Action> actions) {}

    /** `method` and `className` are null when the attribute is absent. */
    record Action(String name, String method, String className, List<Result> results) {}

    /** `type` is null when the result does not name one; the package chain then decides (see `StrutsResultType`). */
    record Result(String name, String type, List<Param> params) {
        Optional<String> param(String paramName) {
            return params.stream().filter(p -> p.name().equals(paramName)).map(Param::value).findFirst();
        }
    }

    record Param(String name, String value) {}

    private static final String ROOT = "struts";

    /** True when the file is plausibly a Struts config, so unrelated XML (poms, Spring beans) is never parsed. */
    static boolean looksLikeStruts(byte[] content) {
        return new String(content, StandardCharsets.ISO_8859_1).contains("<" + ROOT);
    }

    /** Returns empty when the XML root is not `<struts>`. */
    static Optional<StrutsConfig> parse(String file, byte[] content) throws IOException, SAXException {
        Element root = parseDocument(content).getDocumentElement();
        if (!ROOT.equals(root.getTagName())) return Optional.empty();

        List<Constant> constants = new ArrayList<>();
        for (Element constant : children(root, "constant")) {
            constants.add(new Constant(constant.getAttribute("name"), constant.getAttribute("value")));
        }
        List<Package> packages = new ArrayList<>();
        for (Element pkg : children(root, "package")) {
            String defaultResultType = children(pkg, "result-types").stream()
                    .flatMap(types -> children(types, "result-type").stream())
                    .filter(e -> Boolean.parseBoolean(e.getAttribute("default")))
                    .map(e -> e.getAttribute("name"))
                    .findFirst()
                    .orElse(null);
            List<String> parents = Arrays.stream(pkg.getAttribute("extends").split(","))
                    .map(String::trim)
                    .filter(name -> !name.isEmpty())
                    .toList();
            List<Action> actions = new ArrayList<>();
            for (Element action : children(pkg, "action")) {
                List<Result> results = new ArrayList<>();
                for (Element result : children(action, "result")) {
                    List<Param> params = new ArrayList<>();
                    for (Element param : children(result, "param")) {
                        params.add(new Param(param.getAttribute("name"), param.getTextContent().trim()));
                    }
                    results.add(new Result(
                            nonEmpty(result.getAttribute("name")).orElse("success"),
                            nonEmpty(result.getAttribute("type")).orElse(null),
                            List.copyOf(params)));
                }
                actions.add(new Action(
                        action.getAttribute("name"),
                        nonEmpty(action.getAttribute("method")).orElse(null),
                        nonEmpty(action.getAttribute("class")).orElse(null),
                        List.copyOf(results)));
            }
            packages.add(new Package(
                    pkg.getAttribute("name"),
                    pkg.getAttribute("namespace"),
                    Boolean.parseBoolean(pkg.getAttribute("abstract")),
                    defaultResultType,
                    parents,
                    List.copyOf(actions)));
        }
        return Optional.of(new StrutsConfig(file, List.copyOf(constants), List.copyOf(packages)));
    }

    /**
     * Struts files carry a DOCTYPE that points at struts.apache.org, so DOCTYPEs must be accepted, but
     * neither the DTD nor any external entity is ever fetched: no network access and no XXE.
     */
    private static Document parseDocument(byte[] content) throws IOException, SAXException {
        try {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
            factory.setFeature("http://apache.org/xml/features/nonvalidating/load-external-dtd", false);
            factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
            factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
            factory.setXIncludeAware(false);
            factory.setExpandEntityReferences(false);
            factory.setValidating(false);
            DocumentBuilder builder = factory.newDocumentBuilder();
            builder.setEntityResolver((publicId, systemId) -> new InputSource(new StringReader("")));
            // The default handler prints to stderr and continues; a malformed file must fail loudly instead.
            builder.setErrorHandler(new DefaultHandler() {
                @Override
                public void error(SAXParseException e) throws SAXException {
                    throw e;
                }

                @Override
                public void fatalError(SAXParseException e) throws SAXException {
                    throw e;
                }
            });
            return builder.parse(new ByteArrayInputStream(content));
        } catch (ParserConfigurationException e) {
            throw new IllegalStateException("XML parser lacks required security features", e);
        }
    }

    private static List<Element> children(Element parent, String tag) {
        List<Element> result = new ArrayList<>();
        for (Node child = parent.getFirstChild(); child != null; child = child.getNextSibling()) {
            if (child instanceof Element element && element.getTagName().equals(tag)) result.add(element);
        }
        return result;
    }

    private static Optional<String> nonEmpty(String value) {
        return value == null || value.isBlank() ? Optional.empty() : Optional.of(value.trim());
    }
}
